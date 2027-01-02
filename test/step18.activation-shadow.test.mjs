// Step 18 ACT-1 影子日志：只追加、只读，把「用到」对回本轮召回，分三类；不动卡片与召回结果。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import {
  recordRecallShadow, recordUseShadow, readShadowEvents, summarizeShadow, formatShadowReport,
  SHADOW_DIR, SHADOW_STATUS,
} from '../lib/activation-shadow.js'
import { buildAutoRecallContextSmart, installAutoHooks } from '../lib/routine.js'
import { assignAllCardsMode } from './_mode-fixture.mjs'

const log = (s) => console.log('  ✓ ' + s)
const roots = []
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-shadow-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
function putCard(root, id, { title, body, clues = [], kind = 'anchor' }) {
  const dir = path.join(root, kind === 'knowledge' ? 'knowledge' : 'anchors')
  fs.mkdirSync(dir, { recursive: true })
  const fm = ['---', `id: "${id}"`, `title: ${JSON.stringify(title)}`, 'weight: 3', 'tone: ""', 'topic: "测试"', 'scene: ""', 'tag: ""', `clues: ${JSON.stringify(clues)}`, 'eventId: "test"', 'createdAt: "2026-12-31T00:00:00Z"', 'status: active', 'exempt: "none"', 'supersedes: ""', 'supersededBy: ""', '---', '', body, ''].join('\n')
  fs.writeFileSync(path.join(dir, id + '.md'), fm, 'utf8')
}
function fakeRecall(topIds, ranked) {
  return {
    engine: 'vector',
    topK: topIds.length,
    top: topIds.map((id) => ({ card: { id, title: 'T-' + id }, relevance: 0.9 })),
    diagnostics: {
      counts: { selected: topIds.length },
      ranked: ranked.map((x, i) => ({ card: { id: x.id }, relevance: x.rel, rank: i + 1, selected: topIds.includes(x.id), skipped: x.skipped ?? (topIds.includes(x.id) ? null : 'outside-selection') })),
    },
  }
}

try {
  // 1) 三类用到 + 只追加 + 当前回合/翻篇后的去向
  const root = freshRoot('classify')
  const t0 = new Date('2026-12-31T02:00:00+08:00')
  const r1 = fakeRecall(['a', 'b'], [{ id: 'a', rel: 0.9 }, { id: 'b', rel: 0.8 }, { id: 'c', rel: 0.7 }, { id: 'd', rel: 0.6, skipped: 'topic-quota' }])
  const ev1 = recordRecallShadow(root, { source: 'auto', agentId: 'session-one', query: '测试问题', r: r1, now: t0 })
  assert.equal(ev1.type, 'recall')
  assert.deepEqual(ev1.injected.map((x) => x.id), ['a', 'b'])
  assert.deepEqual(ev1.candidates.map((x) => x.id), ['a', 'b', 'c', 'd'])
  assert.equal(ev1.candidates.find((x) => x.id === 'd').skipped, 'topic-quota')
  const file = path.join(root, SHADOW_DIR, '2026-12-30.jsonl')
  assert.ok(fs.existsSync(file), '按 UTC 日追加到 logs/activation-shadow/')
  const firstLine = fs.readFileSync(file, 'utf8').split('\n')[0]

  const ua = recordUseShadow(root, { cardId: 'a', conversationId: 'session-one', now: new Date(t0.getTime() + 20000) })
  assert.equal(ua.status, SHADOW_STATUS.USED_INJECTED)
  assert.deepEqual(ua.injectedEventIds, [ev1.id])
  const uc = recordUseShadow(root, { cardId: 'c', conversationId: 'session-one', now: new Date(t0.getTime() + 30000) })
  assert.equal(uc.status, SHADOW_STATUS.USED_RANKED_NOT_INJECTED)
  assert.equal(uc.rank, 3)
  assert.deepEqual(uc.injectedEventIds, [])
  assert.deepEqual(uc.candidateEventIds, [ev1.id])
  const uz = recordUseShadow(root, { cardId: 'z', conversationId: 'session-one', now: new Date(t0.getTime() + 40000) })
  assert.equal(uz.status, SHADOW_STATUS.USED_NOT_RECALLED)
  assert.deepEqual(uz.scopeEventIds, [ev1.id])
  log('注入过才用上 / 进过候选但没注入 / 没召回：三类都能对上同一回合')

  let s = summarizeShadow(root, { days: 2, now: new Date(t0.getTime() + 60000) })
  assert.equal(s.recalls, 1)
  assert.equal(s.uses, 3)
  assert.deepEqual(s.statusCounts, { used_injected: 1, used_ranked_not_injected: 1, used_not_recalled: 1 })
  assert.deepEqual(s.outcomes, { used: 1, notMarkedClosed: 0, pendingOpen: 1 })
  assert.ok(formatShadowReport(root, { days: 2, now: new Date(t0.getTime() + 60000) }).includes('注入过才用上 1'))
  log('当前回合：已用上 1，未记账的注入卡标为待定，不急着说没用')

  // 下一回合开始：上一回合翻篇；b 成了「未见用到记账」，新回合 d 仍待定
  const t1 = new Date(t0.getTime() + 5 * 60000)
  const ev2 = recordRecallShadow(root, { source: 'auto', agentId: 'session-one', query: '下一问', r: fakeRecall(['d'], [{ id: 'd', rel: 0.8 }]), now: t1 })
  s = summarizeShadow(root, { days: 2, now: new Date(t1.getTime() + 10000) })
  assert.deepEqual(s.outcomes, { used: 1, notMarkedClosed: 1, pendingOpen: 1 })
  const ud = recordUseShadow(root, { cardId: 'd', conversationId: 'session-one', now: new Date(t1.getTime() + 20000) })
  assert.equal(ud.status, SHADOW_STATUS.USED_INJECTED)
  assert.deepEqual(ud.injectedEventIds, [ev2.id])

  // 同一回合里的主动召回也在范围内；手动传会话 id 时标注更准
  const t2 = new Date(t1.getTime() + 2 * 60000)
  const evM = recordRecallShadow(root, { source: 'manual', agentId: 'session-one', query: '主动查一下', r: fakeRecall(['e'], [{ id: 'e', rel: 0.8 }, { id: 'f', rel: 0.5 }]), now: t2 })
  const ue = recordUseShadow(root, { cardId: 'e', conversationId: 'session-one', now: new Date(t2.getTime() + 10000) })
  assert.equal(ue.status, SHADOW_STATUS.USED_INJECTED)
  assert.deepEqual(ue.injectedEventIds, [evM.id])
  const uf = recordUseShadow(root, { cardId: 'f', conversationId: 'session-one', now: new Date(t2.getTime() + 20000) })
  assert.equal(uf.status, SHADOW_STATUS.USED_RANKED_NOT_INJECTED)
  assert.deepEqual(uf.candidateEventIds, [evM.id])
  s = summarizeShadow(root, { days: 2, now: new Date(t2.getTime() + 30000) })
  assert.deepEqual(s.outcomes, { used: 3, notMarkedClosed: 1, pendingOpen: 0 })
  assert.deepEqual(s.statusCounts, { used_injected: 3, used_ranked_not_injected: 2, used_not_recalled: 1 })
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines[0], firstLine, '旧行原样保留，只追加')
  assert.equal(lines.length, 9, '3 次召回 + 6 次用到，逐条追加')
  log('下一回合才把上一回合的未记账卡归到「未见用到记账」；主动召回也纳入；文件只追加')

  // 2) 旧 conversationId 对不上 agentId：近 10 分钟仅一个会话自动召回时借用它
  const root2 = freshRoot('fallback')
  const tf = new Date('2026-12-31T03:00:00+08:00')
  recordRecallShadow(root2, { source: 'auto', agentId: 'agent-x', query: '问题', r: fakeRecall(['a'], [{ id: 'a', rel: 0.9 }]), now: tf })
  const ub = recordUseShadow(root2, { cardId: 'a', conversationId: 'legacy-qq', now: new Date(tf.getTime() + 60000) })
  assert.equal(ub.matchedBy, 'recent-agent')
  assert.equal(ub.status, SHADOW_STATUS.USED_INJECTED)
  const root3 = freshRoot('none')
  const un = recordUseShadow(root3, { cardId: 'a', conversationId: 'session-empty', now: tf })
  assert.equal(un.matchedBy, 'none')
  assert.equal(un.status, SHADOW_STATUS.USED_NOT_RECALLED)
  log('旧会话 id 的唯一近期自动召回可借用；一条召回都没有时老实记没召回')

  // 3) 真接关键词自动召回：回调拿得到诊断；pre-step 落影子且注入张数不再对向量输出算成 0
  const root4 = freshRoot('wiring')
  putCard(root4, 'tail', { title: '硬纸板尾翼-跑的是 demo_show.py 慢摇脚本', clues: ['尾翼', '硬纸板', '舵机', '脚本'], body: '用户用纸板剪了尾翼，装在舵机上摇，跑的是 demo_show.py。' })
  putCard(root4, 'sunset', { title: '老家江城的晚霞', clues: ['晚霞', '江城', '植物园'], body: '江城老家晚霞照片下面那片林子是植物园。' })
  assignAllCardsMode(root4)
  const cfg4 = { root: root4, recallEngine: 'keyword', recallTopK: 2, recallCooldownMinutes: 0, recallMinRelevance: 0.1, autoRecall: true, autoOrganize: false, recallHook: false }
  const tw = new Date('2026-12-31T04:00:00+08:00')
  let observed = null
  const autoText = await buildAutoRecallContextSmart(root4, cfg4, '尾翼装在舵机上跑的是哪个脚本', { now: tw, onResult: (r) => { observed = r } })
  assert.ok(autoText && autoText.includes('demo_show.py'))
  assert.ok(observed && Array.isArray(observed.diagnostics?.ranked))
  assert.ok(observed.diagnostics.ranked.some((x) => x.card.id === 'tail'))

  const handlers = {}
  const ctx = {
    on(name, fn) { handlers[name] = fn },
    effect() { return () => {} },
    systemPrompt: { section() {}, context() {} },
  }
  const hooks = installAutoHooks(ctx, () => cfg4, { clock: () => tw })
  const decision = { kind: 'allow', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '尾翼装在舵机上跑的是哪个脚本' }] }] }
  const out = await handlers['agent/pre-step']({ agent: { id: 'session-wire', session: { header: {} } }, signal: { aborted: false } }, async () => decision)
  assert.ok(out.messages.length > decision.messages.length)
  assert.ok(out.messages.some((m) => JSON.stringify(m).includes('demo_show.py')))
  assert.ok(hooks.stats.lastAutoRecallHits >= 1, '向量输出风格算 0 的老问题一并修了（关键词 top 张数）')
  const evs = readShadowEvents(root4, { days: 1, now: tw })
  const autoEv = evs.filter((e) => e.type === 'recall').at(-1)
  assert.equal(autoEv.source, 'auto')
  assert.equal(autoEv.agentId, 'session-wire')
  assert.ok(autoEv.injected.some((x) => x.id === 'tail'))
  assert.ok(autoEv.candidates.some((x) => x.id === 'tail'))
  const uw = recordUseShadow(root4, { cardId: 'tail', conversationId: 'session-wire', now: new Date(tw.getTime() + 5000) })
  assert.equal(uw.status, SHADOW_STATUS.USED_INJECTED)
  log('自动召回回调、pre-step 落盘、用到对回本轮全部接通；hits 记为实际注入张数')

  console.log('  ✓ Step 18 ACT-1 影子日志测试全过')
} finally {
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch {} }
}

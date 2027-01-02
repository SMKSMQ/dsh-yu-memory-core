// Step 19 REF-1 证据/拒答影子：冻结 v4 规则的 JS 移植 + 只追加日志；不改召回结果与回答。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import {
  buildLexicalStats, lexicalFeatures, assessEvidence, cardEvidenceText,
  recordEvidenceShadow, readEvidenceShadowEvents, summarizeEvidenceShadow,
  formatEvidenceShadowReport, EVIDENCE_SHADOW_DIR, EVIDENCE_RULE_VERSION, EVIDENCE_THRESHOLDS,
} from '../lib/evidence-shadow.js'
import { installAutoHooks } from '../lib/routine.js'
import { shutdownVectorWorker } from '../lib/vector-index.js'
import { assignAllCardsMode } from './_mode-fixture.mjs'
import { vectorDepsAvailable } from './_vector-env.mjs'

const log = (s) => console.log('  ✓ ' + s)
const roots = []
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-evshadow-${tag}-`))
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
// 故意不按 relevance 倒序，验证影子按原始相似度重排后再套 v4 规则
function fakeVectorRecall(entries, topK = 3) {
  return {
    engine: 'vector',
    topK,
    top: entries.slice(0, topK).map((e) => ({ card: { id: e.id, title: e.title }, relevance: e.rel })),
    diagnostics: {
      counts: { selected: Math.min(topK, entries.length) },
      ranked: entries.map((e, i) => ({
        card: { id: e.id, title: e.title }, relevance: e.rel, score: e.rel, rank: i + 1,
        selected: i < topK, skipped: i < topK ? null : 'outside-selection',
      })),
    },
  }
}

try {
  // 1) 纯规则：中段靠词面支持放行；词面不足拒绝；高/低/空候选各自归因；槽位缺证据
  const cards = [
    { title: '硬纸板尾翼舵机', clues: ['尾翼纸板'], body: '硬纸板尾翼装在舵机摇臂上。用户剪的尾翼。' },
    { title: '江城晚霞', clues: ['晚霞', '植物园'], body: '老家江城的晚霞，下面那片林子是植物园。' },
    { title: '早餐', clues: ['肉包', '豆浆'], body: '肉包锅贴豆浆。' },
    { title: '面包板', clues: ['面包板'], body: '中间端子横排互通。' },
    { title: '舵机摆臂', clues: ['舵机'], body: '装摆臂前先停中位。' },
  ]
  const stats = buildLexicalStats(cards)
  assert.equal(stats.N, 5)
  const q = '硬纸板尾翼装在哪个舵机上？'
  const lf = lexicalFeatures(q, cards[0].title, cardEvidenceText(cards[0]), stats)
  assert.equal(lf.cov, 1)
  assert.ok(lf.hit >= 4)
  assert.deepEqual(lf.titleMatched.sort(), ['硬纸', '纸板', '板尾', '尾翼', '舵机'].sort())
  const pass = assessEvidence(q, 0.55, cards.map((c, i) => ({ score: i === 0 ? 0.55 : 0.1, title: c.title, text: cardEvidenceText(c) })), { stats })
  assert.equal(pass.ok, true)
  assert.deepEqual(pass.reasons, [])
  assert.equal(pass.extra.cov, 1)
  assert.ok(pass.extra.hit >= 4)
  const weak = assessEvidence('今天天气怎么样', 0.55, cards.map((c, i) => ({ score: i === 0 ? 0.55 : 0.1, title: c.title, text: cardEvidenceText(c) })), { stats })
  assert.equal(weak.ok, false)
  assert.match(weak.reasons[0], /^mid_band_weak_lexical_support\(cov=/)
  assert.equal(EVIDENCE_THRESHOLDS.MID_MIN, 0.53)
  assert.equal(EVIDENCE_THRESHOLDS.VECTOR_MIN, 0.59)
  log('中段 0.55：词面够就放行，词面不够就只记拒答理由')

  const low = assessEvidence(q, 0.4, [{ score: 0.4, title: cards[0].title, text: cardEvidenceText(cards[0]) }], { stats })
  assert.equal(low.ok, false)
  assert.deepEqual(low.reasons, ['low_similarity(0.400<0.53)'])
  const high = assessEvidence('他叫什么名字？', 0.7, [{ score: 0.7, title: '自我介绍', text: '这家伙平时爱笑。' }], { stats })
  assert.equal(high.ok, false)
  assert.deepEqual(high.reasons, ['name_demand_without_naming_evidence'])
  const noCount = assessEvidence('他家里一共有几个兄弟姐妹？', 0.7, [{ score: 0.7, title: '家庭', text: '家里人多，很热闹。' }], { stats })
  assert.equal(noCount.ok, false)
  assert.ok(noCount.reasons.includes('count_demand_without_relevant_concrete_count'))
  const empty = assessEvidence(q, 0, [], { stats })
  assert.equal(empty.ok, false)
  assert.deepEqual(empty.reasons, ['no_candidates'])
  log('低分、空候选、问名字却没名字、问数量却没数字，都只说理由不放行')

  // 2) record：按 raw relevance 排序、只读、只追加、UTC 日文件、非向量/空话不记
  const root = freshRoot('rule')
  putCard(root, 'a', { title: cards[0].title, body: cards[0].body, clues: cards[0].clues })
  putCard(root, 'b', { title: cards[1].title, body: cards[1].body, clues: cards[1].clues })
  putCard(root, 'c', { title: cards[2].title, body: cards[2].body, clues: cards[2].clues })
  putCard(root, 'd', { title: cards[3].title, body: cards[3].body, clues: cards[3].clues })
  putCard(root, 'e', { title: cards[4].title, body: cards[4].body, clues: cards[4].clues })
  const t0 = new Date('2026-12-31T02:00:00+08:00')
  const rawMid = fakeVectorRecall([
    { id: 'c', title: cards[2].title, rel: 0.50 },
    { id: 'a', title: cards[0].title, rel: 0.55 },
    { id: 'e', title: cards[4].title, rel: 0.40 },
    { id: 'b', title: cards[1].title, rel: 0.45 },
    { id: 'd', title: cards[3].title, rel: 0.30 },
  ], 2)
  const before = JSON.stringify(rawMid)
  const ev1 = recordEvidenceShadow(root, { source: 'auto', agentId: 'session-a', query: q, r: rawMid, now: t0 })
  assert.equal(JSON.stringify(rawMid), before, '影子只读，不改召回返回')
  assert.equal(ev1.type, 'evidence_shadow')
  assert.equal(ev1.ruleVersion, EVIDENCE_RULE_VERSION)
  assert.equal(ev1.engine, 'vector')
  assert.equal(ev1.agentId, 'session-a')
  assert.equal(ev1.query, q)
  assert.equal(ev1.top1Score, 0.55, 'top1Score 取原始相似度最高的 a，不是已重排的 top[0]')
  assert.equal(ev1.candidateCount, 5)
  assert.equal(ev1.answerable, true)
  assert.equal(ev1.wouldWithhold, false)
  assert.deepEqual(ev1.reasons, [])
  assert.equal(ev1.ranked[0].id, 'a')
  assert.equal(ev1.ranked[0].score, 0.55)
  assert.equal(ev1.ranked[1].id, 'c')
  const file = path.join(root, EVIDENCE_SHADOW_DIR, '2026-12-30.jsonl')
  assert.ok(fs.existsSync(file), '按 UTC 日追加到 logs/evidence-shadow/')
  const firstLine = fs.readFileSync(file, 'utf8').split('\n')[0]

  const rawLow = fakeVectorRecall([
    { id: 'b', title: cards[1].title, rel: 0.40 },
    { id: 'c', title: cards[2].title, rel: 0.35 },
  ], 1)
  const ev2 = recordEvidenceShadow(root, { source: 'manual', agentId: 'manual-1', query: '他喜欢吃什么？', r: rawLow, now: new Date(t0.getTime() + 1000) })
  assert.equal(ev2.answerable, false)
  assert.equal(ev2.wouldWithhold, true)
  assert.deepEqual(ev2.reasons, ['low_similarity(0.400<0.53)'])

  const rawEmpty = { engine: 'vector', topK: 3, top: [], diagnostics: { ranked: [] } }
  const ev3 = recordEvidenceShadow(root, { source: 'auto', agentId: 'session-b', query: '馆里没有的话题？', r: rawEmpty, now: new Date(t0.getTime() + 2000) })
  assert.equal(ev3.answerable, false)
  assert.deepEqual(ev3.reasons, ['no_candidates'])
  assert.equal(ev3.top1Score, 0)

  const linesBeforeSkip = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length
  assert.equal(recordEvidenceShadow(root, { source: 'auto', agentId: 's', query: q, r: { engine: 'keyword', top: [{ card: { id: 'a' }, relevance: 0.9 }] }, now: t0 }), null)
  assert.equal(recordEvidenceShadow(root, { source: 'auto', agentId: 's', query: '   ', r: rawMid, now: t0 }), null)
  assert.equal(recordEvidenceShadow(root, { source: 'auto', agentId: 's', query: q, r: { ...rawMid, engine: 'keyword-fallback' }, now: t0 }), null)
  const linesAfterSkip = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length
  assert.equal(linesAfterSkip, linesBeforeSkip, '关键词/回退/空 query 都不落 REF-1 影子')
  assert.equal(fs.readFileSync(file, 'utf8').split('\n')[0], firstLine, '旧行原样保留，只追加')
  assert.equal(linesAfterSkip, 3, '两轮有效向量召回 + 一轮空候选，各一条')
  log('只记向量召回：按 raw sim 重排、日志只追加、召回结果一字不改、关键词不落')

  // 3) 汇总与格式化
  const events = readEvidenceShadowEvents(root, { days: 3, now: new Date(t0.getTime() + 60000) })
  assert.equal(events.length, 3)
  assert.equal(events[0].id, ev1.id)
  const s = summarizeEvidenceShadow(root, { days: 3, now: new Date(t0.getTime() + 60000) })
  assert.equal(s.total, 3)
  assert.equal(s.auto, 2)
  assert.equal(s.manual, 1)
  assert.equal(s.midBand, 1)
  assert.equal(s.answerable, 1)
  assert.equal(s.withheld, 2)
  assert.deepEqual(s.reasonCounts.find((r) => r.reason === 'low_similarity'), { reason: 'low_similarity', count: 1 })
  assert.deepEqual(s.reasonCounts.find((r) => r.reason === 'no_candidates'), { reason: 'no_candidates', count: 1 })
  assert.equal(s.recent.length, 3)
  const text = formatEvidenceShadowReport(s)
  assert.match(text, /REF-1/)
  assert.match(text, /只读/)
  assert.match(text, /会放行[^\n]*1|放行 1/)
  assert.match(text, /low_similarity/)
  log('汇总：中段 1、放行 1、会拒答 2，理由分项计数清楚')

  // 4) 空库/不存在目录不炸
  const emptyRoot = freshRoot('empty')
  const es = summarizeEvidenceShadow(emptyRoot, { days: 3, now: t0 })
  assert.equal(es.total, 0)
  assert.match(formatEvidenceShadowReport(es), /还没有日志|0/)
  log('没有日志时汇总给 0，不报错')

  // 5) 真接向量自动召回：pre-step 实际跑 ONNX 向量召回，REF-1 影子落盘且不改注入文本
  if (vectorDepsAvailable()) {
  const root5 = freshRoot('vector-wiring')
  for (const [id, i] of [['a', 0], ['b', 1], ['c', 2], ['d', 3], ['e', 4]]) {
    putCard(root5, id, { title: cards[i].title, body: cards[i].body, clues: cards[i].clues })
  }
  assignAllCardsMode(root5)
  const cfg5 = { root: root5, recallEngine: 'vector', recallTopK: 2, recallCooldownMinutes: 0, autoRecall: true, autoOrganize: false, recallHook: false }
  const tw = new Date('2026-12-31T04:00:00+08:00')
  const handlers = {}
  const ctx = {
    on(name, fn) { handlers[name] = fn },
    effect() { return () => {} },
    systemPrompt: { section() {}, context() {} },
  }
  const hooks = installAutoHooks(ctx, () => cfg5, { clock: () => tw })
  const decision = { kind: 'allow', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: q }] }] }
  const out = await handlers['agent/pre-step']({ agent: { id: 'session-ref1', session: { header: {} } }, signal: { aborted: false } }, async () => decision)
  assert.ok(out.messages.length > decision.messages.length, '自动召回仍正常注入，不被影子影响')
  assert.ok(hooks.stats.lastAutoRecallHits >= 1)
  const vEvents = readEvidenceShadowEvents(root5, { days: 3, now: new Date(tw.getTime() + 60000) })
  const autoEv = vEvents.filter((e) => e.source === 'auto').at(-1)
  assert.ok(autoEv, '向量自动召回落了一条 REF-1 影子')
  assert.equal(autoEv.agentId, 'session-ref1')
  assert.equal(autoEv.engine, 'vector')
  assert.ok(autoEv.query.includes(q))
  assert.ok(autoEv.candidateCount >= 1)
  assert.ok(fs.existsSync(path.join(root5, EVIDENCE_SHADOW_DIR, '2026-12-30.jsonl')))
  shutdownVectorWorker()
  log('真接向量自动召回：pre-step 落 REF-1 影子，注入文本照旧，影子失败/落盘都不改召回')
  } else {
    log('跳过第 5 项真实向量自动召回接线：未检测到本地向量依赖（前面 1–4 项已通过）')
  }
} finally {
  shutdownVectorWorker()
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true })
}

console.log('\nStep 19 REF-1 证据/拒答影子：全部通过 ✓')

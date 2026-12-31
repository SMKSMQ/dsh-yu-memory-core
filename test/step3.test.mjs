// Step 3 巩固层自测：晚间初筛 / 早安转正 / 降权区 / 巩固日志
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, readText, readJsonl, readJson } from '../lib/boundary.js'
import { addCandidate, addJournalEntry, listCandidates } from '../lib/capture.js'
import {
  initialReview, lastInitialReview, promoteCandidate, demoteStale, listConsolidationLog, findCandidate,
} from '../lib/consolidate.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step3-'))
  ensureRoot(root)
  return fn(root)
}
function throws(fn, part) {
  assert.throws(fn, (e) => String(e.message).includes(part), `应抛含「${part}」的错误`)
}

const D = (h, m = 0) => `2026-12-15T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`

ok('3.1 晚间初筛：翻当天 journal + 当天候选全提名 + 历史候选另列 + 写 initial-review 日志', () => withRoot((root) => {
  addJournalEntry(root, { eventId: 'e1', text: '晚上聊插件', at: D(20, 1) })
  addJournalEntry(root, { eventId: 'e2', text: '看了会视频', at: D(21, 30) })
  const c1 = addCandidate(root, { eventId: 'e1', title: '候选一', body: '正文一', weightHint: 3, tone: '认真', createdAt: D(20, 10) })
  const c2 = addCandidate(root, { eventId: 'e2', title: '候选二', body: '正文二', createdAt: D(21, 40) })
  const cOld = addCandidate(root, { eventId: 'e0', title: '昨天没定的', body: '旧候选', createdAt: '2026-12-14T20:00:00+08:00' })
  const cPromoted = addCandidate(root, { eventId: 'e3', title: '已转正的', body: '不该再提名', createdAt: D(10, 0), status: 'promoted' })

  const r = initialReview(root, { day: '2026-12-15', now: new Date(D(23, 0)) })
  assert.equal(r.forDay, '2026-12-15')
  assert.equal(r.catchUp, false)
  assert.equal(r.journalFound, true)
  assert.match(r.journal, /晚上聊插件/)
  assert.deepEqual(r.nominations.map((x) => x.id).sort(), [c1.id, c2.id].sort())
  assert.deepEqual(r.carriedOver.map((x) => x.id), [cOld.id])
  assert.equal(r.log.action, 'initial-review')
  assert.equal(r.log.forDay, '2026-12-15')
  assert.deepEqual(r.log.nominations.sort(), [c1.id, c2.id].sort())
  assert.equal(r.log.carriedOver.includes(cOld.id), true)
  assert.equal(r.log.nominations.includes(cPromoted.id), false)
  const logs = listConsolidationLog(root, { day: '2026-12-15' })
  assert.equal(logs.length, 1)
  assert.equal(logs[0].action, 'initial-review')
  assert.equal(lastInitialReview(root).id, r.log.id)
}))

ok('3.1 早安补做：翻昨晚 journal，日志记 auto-fill（forDay 昨天）', () => withRoot((root) => {
  addJournalEntry(root, { eventId: 'e1', text: '昨晚小账本', at: '2026-12-14T21:00:00+08:00' })
  const c = addCandidate(root, { eventId: 'e1', title: '昨晚候选', body: 'x', createdAt: '2026-12-14T21:05:00+08:00' })
  const r = initialReview(root, { day: '2026-12-14', now: new Date('2026-12-15T08:00:00+08:00') })
  assert.equal(r.catchUp, true)
  assert.equal(r.log.action, 'auto-fill')
  assert.equal(r.log.forDay, '2026-12-14')
  assert.deepEqual(r.nominations.map((x) => x.id), [c.id])
  assert.match(r.log.note, /早安补做/)
  // 日志写在动作发生当天 12-15
  const logs = listConsolidationLog(root, { day: '2026-12-15' })
  assert.equal(logs.length, 1)
  assert.match(r.journal, /昨晚小账本/)
  // 没小账本也不报错
  const r2 = initialReview(root, { day: '2026-12-13', now: new Date('2026-12-15T08:01:00+08:00') })
  assert.equal(r2.journalFound, false)
  assert.equal(r2.log.action, 'auto-fill')
}))

ok('3.2 转正为锚点卡：frontmatter 对齐约定、候选追加 promoted 快照、写 promote 日志', () => withRoot((root) => {
  const c = addCandidate(root, { eventId: 'evt-1', title: '称呼约定', body: '他叫我小助手，我叫他用户', source: 'chat', scene: '睡前聊天', topic: '用户', clues: '称呼,名字', weightHint: 2, tone: '', createdAt: D(20, 30) })
  const r = promoteCandidate(root, {
    candidateId: c.id, weight: 4, tone: '认真', topic: '用户', cardId: 'card-20261215-001',
  }, { now: new Date(D(23, 30)) })
  assert.equal(r.cards.length, 1)
  assert.equal(r.cards[0].kind, 'anchor')
  assert.equal(r.cards[0].id, 'card-20261215-001')
  assert.equal(r.cards[0].rel, 'anchors/card-20261215-001.md')
  const text = readText(root, 'anchors/card-20261215-001.md')
  assert.match(text, /^---\n/)
  assert.match(text, /title: "称呼约定"/)
  assert.match(text, /weight: 4/)
  assert.match(text, /tone: "认真"/)
  assert.match(text, /topic: "用户"/)
  assert.match(text, /clues: \["称呼","名字"\]/)
  assert.match(text, /status: active/)
  assert.match(text, /exempt: "none"/)
  assert.match(text, /他叫我小助手，我叫他用户/)
  assert.match(text, /createdAt: "2026-12-15T23:30:00\+08:00"/)

  // 原候选文件追加 promoted 快照：旧行仍在，新行 status=promoted
  const file = `${root}\\candidates\\2026-12-15.jsonl`
  const raw = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)
  assert.equal(raw.length, 2)
  const promoted = JSON.parse(raw[1])
  assert.equal(promoted.status, 'promoted')
  assert.equal(promoted.weight, 4)
  assert.equal(promoted.weightHint, 2)
  assert.equal(promoted.tone, '认真')
  assert.equal(promoted.topic, '用户')
  assert.equal(promoted.promotedRef, 'card-20261215-001')
  assert.equal(listCandidates(root, { status: 'promoted' }).length, 1)
  assert.equal(listCandidates(root, { status: 'candidate' }).length, 0)

  const logs = listConsolidationLog(root, { day: '2026-12-15' })
  const plog = logs.find((l) => l.action === 'promote')
  assert.equal(plog.candidateId, c.id)
  assert.equal(plog.cardId, 'card-20261215-001')
  assert.equal(plog.from, 'candidate')
  assert.equal(plog.to, 'promoted')

  // 不能重复转正
  throws(() => promoteCandidate(root, { candidateId: c.id, weight: 4 }), '只有 candidate 才能转正')
}))

ok('3.2 转正为知识条目：frontmatter 带 section/tag/source/useWhen/notWhen；weight=5 自动豁免', () => withRoot((root) => {
  const c = addCandidate(root, { eventId: 'evt-2', title: '长期数据不要放安装目录', body: '程序更新会覆盖。', source: '聊天', createdAt: D(20, 35) })
  const r = promoteCandidate(root, {
    candidateId: c.id, kind: 'knowledge', weight: 3, tone: '认真', topic: '系统',
    section: '系统/规则', tag: '存储', source: '2026-12-13 实测', useWhen: '决定长期数据放哪时', notWhen: '可随时重新生成的缓存',
    content: '长期数据永远不要放在程序安装目录里。', knowledgeId: 'know-20261215-001',
  }, { now: new Date(D(23, 35)) })
  assert.equal(r.cards[0].kind, 'knowledge')
  assert.equal(r.cards[0].id, 'know-20261215-001')
  const text = readText(root, 'knowledge/entries/know-20261215-001.md')
  assert.match(text, /section: "系统\/规则"/)
  assert.match(text, /tag: "存储"/)
  assert.match(text, /useWhen: "决定长期数据放哪时"/)
  assert.match(text, /notWhen: "可随时重新生成的缓存"/)
  assert.match(text, /长期数据永远不要放在程序安装目录里。/)
  assert.equal(readText(root, r.cards[0].rel) !== null, true)

  const c5 = addCandidate(root, { eventId: 'evt-3', title: '承诺', body: '答应他的事', createdAt: D(20, 36) })
  const r5 = promoteCandidate(root, { candidateId: c5.id, weight: 5, tone: '认真' }, { now: new Date(D(23, 36)) })
  assert.equal(r5.candidate.weight, 5)
  const anchor = readText(root, r5.cards[0].rel)
  assert.match(anchor, /exempt: "weight5"/)
}))

ok('3.2 both：一次生成锚点+知识，返回两张卡', () => withRoot((root) => {
  const c = addCandidate(root, { eventId: 'evt-4', title: '两样都写', body: '内容', createdAt: D(20, 40) })
  const r = promoteCandidate(root, { candidateId: c.id, kind: 'both', weight: 4, section: '测试', tag: 't' }, { now: new Date(D(23, 40)) })
  assert.equal(r.cards.length, 2)
  assert.equal(r.cards[0].kind, 'anchor')
  assert.equal(r.cards[1].kind, 'knowledge')
  assert.equal(r.candidate.promotedRef, r.cards.map((x) => x.id).join(','))
  assert.equal(listConsolidationLog(root).filter((l) => l.action === 'promote').length, 2)
}))

ok('3.2 校验与不覆盖：非法 weight、状态不对、已存在卡片 id 均拒绝且不留下脏数据', () => withRoot((root) => {
  const c = addCandidate(root, { eventId: 'evt-5', title: 't', body: 'b', createdAt: D(20, 50) })
  throws(() => promoteCandidate(root, { candidateId: c.id, weight: 9 }), 'weight 必须是 1-5')
  throws(() => promoteCandidate(root, { candidateId: c.id, weight: 3, tone: '开心' }), 'tone 必须是')
  throws(() => promoteCandidate(root, { candidateId: 'cand-none', weight: 3 }), '找不到候选')
  // 目标卡片已存在 → 拒绝，不能覆盖旧卡
  const c2 = addCandidate(root, { eventId: 'evt-6', title: '已有同名卡', body: 'b', createdAt: D(20, 51) })
  fs.writeFileSync(path.join(root, 'anchors', 'card-fixed.md'), 'OLD CARD', 'utf8')
  throws(() => promoteCandidate(root, { candidateId: c2.id, weight: 3, cardId: 'card-fixed' }), 'EEXIST')
  assert.equal(readText(root, 'anchors/card-fixed.md'), 'OLD CARD')
  const found = findCandidate(root, c2.id)
  assert.equal(found.record.status, 'candidate') // 没有写入 promoted 快照
  assert.equal(listConsolidationLog(root).filter((l) => l.action === 'promote').length, 0)
}))

ok('3.3 降权区：超过 7 天仍待定的候选追加 demoted、不删原行、写 demote 日志；未到期与已转正不动', () => withRoot((root) => {
  const oldC = addCandidate(root, { eventId: 'e1', title: '老候选', body: 'b', createdAt: '2026-12-01T10:00:00+08:00' })
  const fresh = addCandidate(root, { eventId: 'e2', title: '新候选', body: 'b', createdAt: '2026-12-12T10:00:00+08:00' })
  const promoted = addCandidate(root, { eventId: 'e3', title: '转正过的', body: 'b', createdAt: '2026-12-01T11:00:00+08:00' })
  promoteCandidate(root, { candidateId: promoted.id, weight: 3 }, { now: new Date('2026-12-02T10:00:00+08:00') })
  // 12-15 10:30 → oldC 满 14 天多，fresh 才 3 天
  const r = demoteStale(root, { now: new Date('2026-12-15T10:30:00+08:00'), demoteDays: 7 })
  assert.deepEqual(r.demoted.map((x) => x.id), [oldC.id])
  assert.equal(r.logs.length, 1)
  assert.equal(r.logs[0].action, 'demote')
  const found = findCandidate(root, oldC.id)
  assert.equal(found.record.status, 'demoted')
  assert.equal(found.record.demotedAt, '2026-12-15T10:30:00+08:00')
  // 原 JSONL 旧行还在（只增不删）
  const raw = readText(root, 'candidates/2026-12-01.jsonl').trim().split(/\r?\n/)
  assert.equal(raw.length, 4) // oldC 原始 + promoted 原始 + promoted 转正快照 + oldC 降权快照
  // oldC 原始行仍在
  assert.equal(raw.some((l) => JSON.parse(l).id === oldC.id && JSON.parse(l).status === 'candidate'), true)
  assert.equal(raw.some((l) => JSON.parse(l).id === oldC.id && JSON.parse(l).status === 'demoted'), true)
  // fresh 未到期不动
  assert.equal(findCandidate(root, fresh.id).record.status, 'candidate')
  // 再跑一遍不会重复降权
  const r2 = demoteStale(root, { now: new Date('2026-12-15T10:31:00+08:00'), demoteDays: 7 })
  assert.equal(r2.demoted.length, 0)
  const logs = listConsolidationLog(root, { day: '2026-12-15' }).filter((l) => l.action === 'demote')
  assert.equal(logs.length, 1)
}))

ok('3.4 巩固日志：按时间倒序、可按天筛选、limit 生效、读最近一次初筛', () => withRoot((root) => {
  addJournalEntry(root, { eventId: 'e1', text: 'x', at: '2026-12-14T21:00:00+08:00' })
  initialReview(root, { day: '2026-12-14', now: new Date('2026-12-14T23:00:00+08:00') })
  initialReview(root, { day: '2026-12-14', now: new Date('2026-12-15T08:00:00+08:00') })
  const c = addCandidate(root, { eventId: 'e1', title: 't', body: 'b', createdAt: '2026-12-14T20:00:00+08:00' })
  promoteCandidate(root, { candidateId: c.id, weight: 3 }, { now: new Date('2026-12-15T08:05:00+08:00') })
  const all = listConsolidationLog(root, {})
  assert.equal(all[0].action, 'promote')
  assert.equal(all.length, 3)
  assert.equal(listConsolidationLog(root, { day: '2026-12-14' }).length, 1)
  assert.equal(listConsolidationLog(root, { day: '2026-12-15' }).length, 2)
  assert.equal(listConsolidationLog(root, { limit: 1 }).length, 1)
  assert.equal(lastInitialReview(root).action, 'auto-fill')
}))

await okAsync('工具层：注册巩固工具，并按「记候选 → 初筛 → 转正 → 降权 → 看日志」走通', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step3-plugin-'))
  ensureRoot(root)
  try {
    const mod = await import('../index.js')
    const tools = new Map()
    const ctx = { tools: { register: (t) => tools.set(t.name, t) } }
    mod.apply(ctx, { root })
    const names = [...tools.keys()]
    for (const need of [
      'memory_candidate', 'memory_candidates', 'memory_collect', 'memory_collect_list',
      'memory_consolidation_log', 'memory_demote_stale', 'memory_evening_screen',
      'memory_journal', 'memory_promote', 'memory_status',
    ]) {
      assert.equal(names.includes(need), true, `缺少工具 ${need}`)
    }
    const c = await tools.get('memory_candidate').execute({ eventId: 'evt-1', title: '工具候选', body: '正文', weightHint: 3, tone: '笑' })
    assert.match(c.text, /已记候选卡：cand-/)
    await tools.get('memory_journal').execute({ eventId: 'evt-1', text: '今天聊了插件' })
    const s = await tools.get('memory_evening_screen').execute({})
    assert.match(s.text, /晚间初筛/)
    assert.match(s.text, /当天候选 1 条（全部提名）/)
    assert.match(s.text, /工具候选/)
    // 取候选 id
    const candId = /(cand-[a-z0-9-]+)/i.exec(c.text)[1]
    const p = await tools.get('memory_promote').execute({ candidateId: candId, weight: 4, tone: '笑', kind: 'anchor' })
    assert.match(p.text, /转正完成/)
    assert.match(p.text, /锚点卡：card-/)
    assert.match(p.text, /已写巩固日志 promote 1 条/)
    const p2 = await tools.get('memory_promote').execute({ candidateId: candId, weight: 4 })
    assert.match(p2.text, /转正没做成：.*只有 candidate 才能转正/)
    const d = await tools.get('memory_demote_stale').execute({})
    assert.match(d.text, /没有超过 7 天仍待定的候选/)
    const l = await tools.get('memory_consolidation_log').execute({})
    assert.match(l.text, /最近一次初筛\/补做：action=initial-review/)
    assert.match(l.text, /\[promote\]/)
    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /Step 3 巩固层/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\n通过 ${passed} 项`)

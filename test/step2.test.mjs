// Step 2 采集层自测：候选卡、小账本、写入接口
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, readText, readJsonl, foldById } from '../lib/boundary.js'
import {
  addCandidate, listCandidates, addJournalEntry, readJournal, listJournalDays,
  storeSummary, normalizeClues, toLocalIso,
} from '../lib/capture.js'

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step2-'))
  ensureRoot(root)
  try { return fn(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
function throws(fn, part) {
  assert.throws(fn, (e) => String(e.message).includes(part), `应抛含「${part}」的错误`)
}

ok('线索归一化', () => {
  assert.deepEqual(normalizeClues('称呼，名字、鱼'), ['称呼', '名字', '鱼'])
  assert.deepEqual(normalizeClues([' a ', 'b', 'c', 'd', 'e']), ['a', 'b', 'c', 'd'])
  assert.deepEqual(normalizeClues(undefined), [])
})

ok('候选卡：写入当天 JSONL、校验、列表筛选', () => withRoot((root) => {
  const r1 = addCandidate(root, {
    eventId: 'evt-1', title: '今天聊到的要紧事', body: '晟说他下周可能出差', source: 'chat',
    scene: '晚上聊天', topic: '用户', clues: '出差，约定', weightHint: 3, tone: '认真',
    createdAt: '2026-12-15T20:30:00+08:00',
  })
  assert.match(r1.id, /^cand-/)
  assert.equal(r1.file, 'candidates/2026-12-15.jsonl')
  const rows = readJsonl(root, r1.file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, r1.id)
  assert.equal(rows[0].status, 'candidate')
  assert.deepEqual(rows[0].clues, ['出差', '约定'])
  assert.equal(rows[0].createdAt, '2026-12-15T20:30:00+08:00')

  const r2 = addCandidate(root, { eventId: 'evt-2', title: '第二条', body: '内容', createdAt: '2026-12-16T09:00:00+08:00' })
  assert.equal(r2.file, 'candidates/2026-12-16.jsonl')
  const all = listCandidates(root, { limit: 10 })
  assert.equal(all.length, 2)
  assert.equal(all[0].id, r2.id) // 新的在前
  const day15 = listCandidates(root, { day: '2026-12-15' })
  assert.equal(day15.length, 1)
  assert.equal(day15[0].id, r1.id)
  assert.equal(listCandidates(root, { status: 'promoted' }).length, 0)
  assert.equal(listCandidates(root, { status: 'candidate' }).length, 2)

  throws(() => addCandidate(root, { eventId: '', title: 'x', body: 'y' }), '候选卡字段不合法')
  throws(() => addCandidate(root, { eventId: 'e', title: 'x', body: 'y', tone: '开心' }), '候选卡字段不合法')
  throws(() => addCandidate(root, { eventId: 'e', title: 'x', body: 'y', status: 'weird' }), 'status 必须是')
  throws(() => addCandidate(root, { eventId: 'e', title: 'x', body: 'y', weightHint: 9 }), '候选卡字段不合法')
  throws(() => listCandidates(root, { status: 'weird' }), 'status 必须是')
}))

ok('候选卡：追加只增不删，同一 id 折叠取最后一条', () => withRoot((root) => {
  const r = addCandidate(root, { id: 'cand-fixed', eventId: 'e1', title: 't', body: 'b', createdAt: '2026-12-15T10:00:00+08:00' })
  const file = r.file
  // 模拟后续状态变更：同 id 追加新快照
  const next = { ...r.record, status: 'promoted', updatedAt: '2026-12-16T08:00:00+08:00' }
  fs.appendFileSync(path.join(root, file), JSON.stringify(next) + '\n', 'utf8')
  const rows = readJsonl(root, file)
  assert.equal(rows.length, 2)
  const folded = foldById(rows)
  assert.equal(folded.get('cand-fixed').status, 'promoted')
  assert.equal(listCandidates(root, { limit: 5 })[0].status, 'promoted')
}))

ok('小账本：按天归档、追加行、只增不删', () => withRoot((root) => {
  const a = addJournalEntry(root, { eventId: 'e1', text: '他：晚上好', source: 'chat', at: '2026-12-15T20:01:00+08:00' })
  assert.equal(a.file, 'journal/2026-12-15.md')
  assert.equal(a.line, '- 20:01 [source:chat] [eventId:e1] 他：晚上好')
  const b = addJournalEntry(root, { eventId: 'e2', text: '我：晚上好呀', at: '2026-12-15T20:02:00+08:00' })
  assert.equal(b.file, 'journal/2026-12-15.md')
  addJournalEntry(root, { eventId: 'e3', text: '第二天的事', at: '2026-12-16T08:00:00+08:00' })
  const text = readText(root, 'journal/2026-12-15.md')
  assert.match(text, /^# 2026-12-15 小账本/)
  assert.equal(text.split('\n').filter((l) => l.startsWith('- ')).length, 2)
  assert.equal(readText(root, 'journal/2026-12-16.md').includes('第二天的事'), true)
  assert.equal(readJournal(root, '2026-12-15').includes('我：晚上好呀'), true)
  assert.equal(readJournal(root, '2026-12-20'), null)
  assert.deepEqual(listJournalDays(root), ['2026-12-15', '2026-12-16'])
  throws(() => addJournalEntry(root, { eventId: 'e4', text: '   ' }), '小账本条字段不合法')
  throws(() => addJournalEntry(root, { text: '没有事件号' }), '小账本条字段不合法')
  throws(() => readJournal(root, '2026/12/15'), 'day 格式')
}))

ok('汇总统计 storeSummary', () => withRoot((root) => {
  addCandidate(root, { eventId: 'e1', title: 't', body: 'b', createdAt: '2026-12-15T20:00:00+08:00' })
  addJournalEntry(root, { eventId: 'e1', text: 'j', at: '2026-12-15T20:02:00+08:00' })
  const s = storeSummary(root)
  assert.deepEqual(s, { candidates: 1, candidatesOpen: 1, pendingOpen: 0, journalDays: 1 })
}))

await okAsync('插件入口注册采集工具并可通过 mock ctx 执行写入', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step2-plugin-'))
  ensureRoot(root)
  try {
    const mod = await import('../index.js')
    const tools = new Map()
    const ctx = { tools: { register: (t) => tools.set(t.name, t) }, effect() {} }
    mod.apply(ctx, { root })
    const names = [...tools.keys()]
    for (const need of ['memory_candidate', 'memory_candidates', 'memory_journal', 'memory_status']) {
      assert.equal(names.includes(need), true, `缺少工具 ${need}`)
    }
    // v0.23：把助手真实的日常记账习惯写进工具说明，随插件带到别的 AI 面前。
    const journalDesc = tools.get('memory_journal').description
    assert.match(journalDesc, /照日常习惯用/)
    assert.match(journalDesc, /用户近况、心情/)
    assert.match(journalDesc, /不是每条消息都记，也不必非等大事/)
    assert.match(journalDesc, /查资料、随口瞎扯一般不单独记/)
    assert.match(journalDesc, /别为每句话多开一次工具回合/)
    const out1 = await tools.get('memory_candidate').execute({
      eventId: 'evt-9', title: 'Mock 候选', body: '从工具记一张', clues: 'a,b', weightHint: 2, tone: '笑',
    })
    assert.match(out1.text, /已记候选卡：cand-/)
    const out2 = await tools.get('memory_candidates').execute({ limit: 5 })
    assert.match(out2.text, /Mock 候选/)
    const out3 = await tools.get('memory_journal').execute({ eventId: 'evt-9', text: '记一笔小账本' })
    assert.match(out3.text, /已写入小账本/)
    const out6 = await tools.get('memory_status').execute({})
    assert.match(out6.text, /记录概况：候选 1（待定 1）· 挂念 open 0 · 小账本 1 天/)
    // 参数校验失败应返回可读文字而不是抛异常
    const bad = await tools.get('memory_candidate').execute({ eventId: '', title: 'x', body: 'y' })
    assert.match(bad.text, /候选卡没记上/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\n通过 ${passed} 项`)

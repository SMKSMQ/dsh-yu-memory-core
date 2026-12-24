// Step 5 挂念账 · 目的层自测：挂念记录 / 醒来收工先翻（召回带上 open）/ 结果回写沉淀候选
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, readJsonl, readText } from '../lib/boundary.js'
import { PATHS } from '../lib/contract.js'
import { addPending, listPending, findPending, closePending } from '../lib/pending.js'
import { recall } from '../lib/retrieve.js'
import { listCandidates } from '../lib/capture.js'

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step5-'))
  ensureRoot(root)
  return fn(root)
}
function throws(fn, part) {
  assert.throws(fn, (e) => String(e.message).includes(part), `应抛含「${part}」的错误`)
}

const T1 = new Date('2026-12-15T21:00:00+08:00')
const T2 = new Date('2026-12-15T21:05:00+08:00')
const T3 = new Date('2026-12-15T21:10:00+08:00')

ok('5.1 记挂念：必填校验 + 追加 open 快照', () => withRoot((root) => {
  throws(() => addPending(root, { sourceEventId: 'ev-1' }), 'title 必填')
  throws(() => addPending(root, { title: '问问明天吃啥' }), 'sourceEventId 必填')
  const r = addPending(root, {
    title: '明天提醒阿明看更新日志',
    body: '他说 1214 有构建能力增强，想细看',
    sourceEventId: 'chat:msg-001',
    clues: '更新日志, 1214, 构建',
  }, { now: T1 })
  assert.match(r.id, /^pend-\d{8}-\d{6}-/)
  assert.equal(r.record.status, 'open')
  assert.equal(r.record.sourceEventId, 'chat:msg-001')
  assert.deepEqual(r.record.clues, ['更新日志', '1214', '构建'])
  assert.equal(r.record.openedAt, '2026-12-15T21:00:00+08:00')
  assert.equal(r.file, PATHS.pending)
  const rows = readJsonl(root, PATHS.pending)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, '明天提醒阿明看更新日志')
  const got = findPending(root, r.id)
  assert.equal(got.title, '明天提醒阿明看更新日志')
  assert.equal(findPending(root, 'nope'), null)
}))

ok('5.1 列挂念：只看 open、按起念时间倒序、状态筛选', () => withRoot((root) => {
  const a = addPending(root, { title: '旧事', sourceEventId: 'ev-a' }, { now: T1 })
  const b = addPending(root, { title: '新事', sourceEventId: 'ev-b', clues: ['挂念'] }, { now: T2 })
  const c = addPending(root, { title: '已了结', sourceEventId: 'ev-c' }, { now: T3 })
  closePending(root, { id: c.id, result: '办完了', remember: false }, { now: T3 })
  const open = listPending(root, { status: 'open' })
  assert.deepEqual(open.map((p) => p.id), [b.id, a.id])
  const closed = listPending(root, { status: 'closed' })
  assert.deepEqual(closed.map((p) => p.id), [c.id])
  const all = listPending(root, { status: 'all', limit: 2 })
  assert.equal(all.length, 2)
  assert.equal(all[0].id, c.id)
  assertsThrowsStatus(root)
}))
function assertsThrowsStatus(root) {
  throws(() => listPending(root, { status: 'weird' }), 'status 必须是')
}

ok('5.3 结果回写：closed + 结果 + 默认沉淀候选，旧 open 快照仍保留（只增）', () => withRoot((root) => {
  const r = addPending(root, {
    title: '问问阿明昨晚扫雷想不想接着玩',
    body: '玩到一半他让先停',
    sourceEventId: 'chat:msg-100',
    clues: '扫雷, 游戏',
  }, { now: T1 })
  const closedAt = new Date('2026-12-15T21:20:00+08:00')
  const res = closePending(root, { id: r.id, result: '他说先不玩了，改天再开' }, { now: closedAt })
  assert.equal(res.record.status, 'closed')
  assert.equal(res.record.result, '他说先不玩了，改天再开')
  assert.equal(res.record.closedAt, '2026-12-15T21:20:00+08:00')
  assert.equal(res.record.updatedAt, '2026-12-15T21:20:00+08:00')
  const rows = readJsonl(root, PATHS.pending)
  assert.equal(rows.length, 2, 'open 快照 + closed 快照都应保留')
  assert.equal(rows[0].status, 'open')
  assert.equal(rows[1].status, 'closed')
  assert.equal(findPending(root, r.id).result, '他说先不玩了，改天再开')

  assert.match(res.candidateId, /^cand-\d{8}-\d{6}-/)
  assert.equal(res.candidate.status, 'candidate')
  assert.equal(res.candidate.source, 'pending')
  assert.equal(res.candidate.eventId, 'chat:msg-100')
  assert.equal(res.candidate.scene, '挂念账回写')
  assert.equal(res.candidate.title, '挂念了结：问问阿明昨晚扫雷想不想接着玩')
  assert.match(res.candidate.body, /原挂念：玩到一半他让先停/)
  assert.match(res.candidate.body, /结果：他说先不玩了，改天再开/)
  assert.equal(res.candidate.weight, undefined)
  assert.deepEqual(res.candidate.clues, ['扫雷', '游戏'])
  const cands = listCandidates(root, { status: 'candidate' })
  assert.equal(cands.length, 1)
  assert.equal(cands[0].id, res.candidateId)
  const candFile = `${PATHS.candidatesDir}/2026-12-15.jsonl`
  const candRows = readJsonl(root, candFile)
  assert.equal(candRows.length, 1)
  assert.equal(candRows[0].id, res.candidateId)
}))

ok('5.3 回写校验：空的 result、不存在的 id、已 closed 的再关都拒绝', () => withRoot((root) => {
  const r = addPending(root, { title: '还没做的事', sourceEventId: 'ev-1' }, { now: T1 })
  throws(() => closePending(root, { id: r.id, result: '  ' }), 'result 必填')
  throws(() => closePending(root, { id: 'pend-nope', result: '完成了' }), '找不到挂念记录')
  closePending(root, { id: r.id, result: '完成了', remember: false }, { now: T2 })
  throws(() => closePending(root, { id: r.id, result: '再关一次' }), '只有 open 才能回写结果')
  assert.equal(readJsonl(root, PATHS.pending).length, 2)
  assert.equal(listCandidates(root, { status: 'candidate' }).length, 0, 'remember=false 不沉淀候选')
}))

ok('5.2 醒来/收工先翻：召回一并带回 open 挂念（命中线索排前）', () => withRoot((root) => {
  const a = addPending(root, { title: '周末去复查牙齿', sourceEventId: 'ev-a' }, { now: T1 })
  const b = addPending(root, {
    title: '问问阿明更新日志里的构建能力',
    sourceEventId: 'ev-b',
    clues: ['更新日志', '构建'],
  }, { now: T2 })
  const c = addPending(root, { title: '已经办完的事', sourceEventId: 'ev-c' }, { now: T3 })
  closePending(root, { id: c.id, result: '办完了', remember: false }, { now: T3 })
  const r = recall(root, { text: '更新日志 构建能力 别漏', now: T3, topK: 3 })
  assert.equal(r.pendingOpenTotal, 2, '只带 open，不带 closed')
  assert.equal(r.pendingOpen.length, 2)
  assert.equal(r.pendingOpen[0].id, b.id, '命中当前线索的排前面')
  assert.equal(r.pendingOpen[0].matched, true)
  assert.ok(r.pendingOpen[0].hits.length >= 1)
  assert.equal(r.pendingOpen[1].id, a.id)
  assert.equal(r.pendingOpen[1].matched, false)
  const empty = recall(root, { text: '随便聊点别的', now: T3 })
  assert.equal(empty.pendingOpenTotal, 2)
}))

ok('5.2 空库召回：挂念账 open 为 0 也不报错', () => withRoot((root) => {
  const r = recall(root, { text: '今天聊什么', now: T1 })
  assert.equal(r.pendingOpenTotal, 0)
  assert.deepEqual(r.pendingOpen, [])
}))

await okAsync('工具层：注册 15 个工具，挂念三件套可用，召回输出带挂念账小节', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step5-plugin-'))
  ensureRoot(root)
  try {
    const mod = await import('../index.js')
    const tools = new Map()
    const sections = []
    const ctx = {
      tools: { register: (t) => tools.set(t.name, t) },
      systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
    }
    mod.apply(ctx, { root })
    assert.ok(tools.size >= 15)
    for (const need of ['memory_pending_add', 'memory_pending_list', 'memory_pending_close', 'memory_recall']) {
      assert.equal(tools.has(need), true, `缺少工具 ${need}`)
    }
    assert.match(sections[0].text, /memory_pending_add/)
    assert.match(sections[0].text, /memory_pending_close/)

    const add = await tools.get('memory_pending_add').execute({
      title: '下次把插件第六步接上',
      sourceEventId: 'chat:msg-200',
      body: '他说明天接着来',
      clues: '插件, 第六步',
    })
    assert.match(add.text, /已记挂念：pend-/)
    assert.match(add.text, /来源事件：chat:msg-200/)
    const id = /已记挂念：(pend-[^\n]+)/.exec(add.text)[1]

    const list1 = await tools.get('memory_pending_list').execute({})
    assert.match(list1.text, /挂念账 1 条/)
    assert.match(list1.text, /\[open\]/)
    assert.match(list1.text, /下次把插件第六步接上/)

    const rec1 = await tools.get('memory_recall').execute({ text: '继续插件第六步', topK: 3 })
    assert.match(rec1.text, /挂念账 open 1 条/)
    assert.match(rec1.text, new RegExp(id))
    assert.match(rec1.text, /命中当前线索/)

    const addBad = await tools.get('memory_pending_add').execute({ title: '忘了来源' })
    assert.match(addBad.text, /挂念没记上：sourceEventId 必填/)

    const close = await tools.get('memory_pending_close').execute({ id, result: '第六步也接上了' })
    assert.match(close.text, /已了结挂念/)
    assert.match(close.text, /已沉淀候选卡：cand-/)
    const list2 = await tools.get('memory_pending_list').execute({ status: 'all' })
    assert.match(list2.text, /\[closed\]/)
    assert.match(list2.text, /结果：第六步也接上了/)

    const rec2 = await tools.get('memory_recall').execute({ text: '继续插件第六步', topK: 3 })
    assert.match(rec2.text, /挂念账 open 0 条/)

    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /Step 5 挂念账（目的层）/)
    assert.match(st.text, /memory_pending_add（记挂念）/)
    assert.ok(readText(root, PATHS.pending).includes('"status":"closed"'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\n通过 ${passed} 项`)

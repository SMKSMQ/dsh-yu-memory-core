// Step 21 PM-1 薄版挂念：时点/到期/证据/状态/提醒发出；旧记录兼容；不碰真实库。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import { validatePending } from '../lib/contract.js'
import {
  addPending, listPending, findPending, closePending, updatePending, markPendingReminded, voidPending,
  pendingState, pendingReminderDue, pendingView, PENDING_STATE_LABEL,
} from '../lib/pending.js'
import { recall } from '../lib/retrieve.js'
import { buildAutoRecallContext } from '../lib/routine.js'

let passed = 0
const log = (s) => console.log('  ok ' + s)
function ok(name, fn) { fn(); passed += 1; log(name) }
async function okAsync(name, fn) { await fn(); passed += 1; log(name) }
const roots = []
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-pm1-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
const T = (s) => new Date(s)

try {
  ok('21.1 旧挂念默认等待中；时点未到等待/到点可提；需补信息；到期派生作废且 open 列表隐藏', () => {
    const root = freshRoot('state')
    const now = T('2026-12-31T19:00:00+08:00')
    const legacy = addPending(root, { title: '没设时点的老挂念', sourceEventId: 'e1' }, { now })
    assert.equal(legacy.state, 'waiting')
    assert.equal(pendingView(legacy.record, now).stateLabel, '等待中')
    assert.equal(pendingReminderDue(legacy.record, now), false)

    const timed = addPending(root, { title: '八点问问到家没', sourceEventId: 'e2', remindAt: '2026-12-31T20:00:00+08:00', evidence: '他说八点出站' }, { now })
    assert.equal(timed.state, 'waiting')
    assert.equal(pendingState(timed.record, now), 'waiting')
    assert.equal(pendingState(timed.record, T('2026-12-31T20:00:00+08:00')), 'ready')
    assert.equal(pendingReminderDue(timed.record, T('2026-12-31T20:00:00+08:00')), true)

    const info = addPending(root, { title: '等他确认地点', sourceEventId: 'e3', intentState: 'needs_info' }, { now })
    assert.equal(info.state, 'needs_info')
    assert.equal(pendingReminderDue(info.record, now), false)

    const exp = addPending(root, { title: '过期的门票', sourceEventId: 'e4', expireAt: '2026-12-31T21:00:00+08:00' }, { now })
    assert.equal(pendingState(exp.record, T('2026-12-31T20:59:59+08:00')), 'waiting')
    assert.equal(pendingState(exp.record, T('2026-12-31T21:00:00+08:00')), 'void')
    const openLate = listPending(root, { status: 'open', now: T('2026-12-31T21:00:00+08:00') })
    assert.equal(openLate.some((p) => p.id === exp.id), false, '过期的不再出现在 open')
    assert.equal(findPending(root, exp.id).status, 'open', '文件里的 open 快照没被改')
    const allLate = listPending(root, { status: 'all', state: 'void', now: T('2026-12-31T21:00:00+08:00') })
    assert.equal(allLate.some((p) => p.id === exp.id), true)
    assert.equal(PENDING_STATE_LABEL.void, '已作废')
  })

  ok('21.2 更新计划/清除字段/参数校验：非法状态、过期早于时点、重复无时点都拒绝', () => {
    const root = freshRoot('update')
    const now = T('2026-12-31T19:00:00+08:00')
    const r = addPending(root, { title: '待补信息的事', sourceEventId: 'u1' }, { now })
    assert.throws(() => updatePending(root, { id: r.id, intentState: 'done' }), /未了结时只能是/)
    assert.throws(() => updatePending(root, { id: r.id, repeat: 'daily' }), /需要同时给 remindAt/)
    assert.throws(() => updatePending(root, { id: r.id, remindAt: '2026-12-31T21:00:00+08:00', expireAt: '2026-12-31T20:00:00+08:00' }), /expireAt 必须晚于 remindAt/)
    assert.throws(() => updatePending(root, { id: r.id }), /没有要更新的字段/)
    const up = updatePending(root, {
      id: r.id, intentState: 'needs_info', remindAt: '2026-12-31T20:00:00+08:00',
      expireAt: '2026-12-31T23:00:00+08:00', repeat: 'daily', evidence: '先问地点',
    }, { now })
    assert.equal(up.state, 'needs_info')
    assert.equal(up.record.remindAt, '2026-12-31T20:00:00+08:00')
    assert.equal(up.record.repeat, 'daily')
    assert.equal(up.record.evidence, '先问地点')
    const cleared = updatePending(root, { id: r.id, intentState: '', remindAt: '', expireAt: '', repeat: 'once', evidence: '' }, { now })
    assert.equal(cleared.record.intentState, undefined)
    assert.equal(cleared.record.remindAt, undefined)
    assert.equal(cleared.record.expireAt, undefined)
    assert.equal(cleared.record.repeat, undefined)
    assert.equal(cleared.record.evidence, undefined)
    assert.equal(cleared.state, 'waiting')
    closePending(root, { id: r.id, result: '问过了', remember: false }, { now })
    assert.throws(() => updatePending(root, { id: r.id, intentState: 'ready' }, { now }), /已了结或已作废/)
  })

  ok('21.3 提醒发出与了结分开：等待/需补信息不能记已提；once 不重复刷；设新时点或 rearm 才重新到期', () => {
    const root = freshRoot('remind')
    const now = T('2026-12-31T19:00:00+08:00')
    const a = addPending(root, { title: '问问他感冒好点没', sourceEventId: 'm1', remindAt: '2026-12-31T20:00:00+08:00' }, { now })
    assert.throws(() => markPendingReminded(root, { id: a.id }, { now }), /还不能提.*等待中/)
    const b = addPending(root, { title: '等他发证据', sourceEventId: 'm2', intentState: 'needs_info' }, { now })
    assert.throws(() => markPendingReminded(root, { id: b.id }, { now }), /需补信息/)
    const at20 = T('2026-12-31T20:01:00+08:00')
    const m = markPendingReminded(root, { id: a.id }, { now: at20 })
    assert.equal(m.record.remindCount, 1)
    assert.equal(m.record.remindedAt, '2026-12-31T20:01:00+08:00')
    assert.equal(m.record.status, 'open')
    assert.equal(m.state, 'ready')
    assert.equal(pendingReminderDue(m.record, T('2026-12-31T20:05:00+08:00')), false)
    assert.throws(() => markPendingReminded(root, { id: a.id }, { now: T('2026-12-31T20:05:00+08:00') }), /不重复刷/)
    // 新时点晚于上次提醒：到点重新到期
    updatePending(root, { id: a.id, remindAt: '2026-12-31T22:00:00+08:00' }, { now: T('2026-12-31T20:30:00+08:00') })
    assert.equal(pendingReminderDue(findPending(root, a.id), T('2026-12-31T21:59:00+08:00')), false)
    assert.equal(pendingReminderDue(findPending(root, a.id), T('2026-12-31T22:00:00+08:00')), true)
    // rearm 清掉上次提醒、保留次数
    updatePending(root, { id: a.id, rearm: true }, { now: T('2026-12-31T22:01:00+08:00') })
    const re = markPendingReminded(root, { id: a.id }, { now: T('2026-12-31T22:02:00+08:00') })
    assert.equal(re.record.remindCount, 2)
    assert.equal(validatePending(re.record).ok, true)
  })

  ok('21.4 daily/weekly 重复：提醒后推进下一次时点；过期不再提醒；作废与了结分开', () => {
    const root = freshRoot('repeat')
    const now = T('2026-12-31T19:00:00+08:00')
    const d = addPending(root, { title: '每天提醒喝水', sourceEventId: 'r1', remindAt: '2026-12-31T20:00:00+08:00', repeat: 'daily' }, { now })
    const at = T('2026-12-31T20:10:00+08:00')
    const r1 = markPendingReminded(root, { id: d.id }, { now: at })
    assert.equal(r1.record.remindAt, '2027-01-01T20:00:00+08:00')
    assert.equal(Date.parse(r1.record.remindAt) - Date.parse(at), 23 * 3600 * 1000 + 50 * 60 * 1000)
    assert.equal(r1.state, 'waiting')
    assert.equal(pendingReminderDue(r1.record, T('2027-01-01T19:59:00+08:00')), false)
    assert.equal(pendingReminderDue(r1.record, T('2027-01-01T20:00:00+08:00')), true)
    const r2 = markPendingReminded(root, { id: d.id }, { now: T('2027-01-01T20:10:00+08:00') })
    assert.equal(r2.record.remindCount, 2)
    const w = addPending(root, { title: '每周复盘', sourceEventId: 'r2', remindAt: '2026-12-31T20:00:00+08:00', repeat: 'weekly' }, { now })
    const rw = markPendingReminded(root, { id: w.id }, { now: T('2026-12-31T20:10:00+08:00') })
    assert.equal(rw.record.remindAt, '2027-01-07T20:00:00+08:00')
    assert.equal(Date.parse(rw.record.remindAt) - Date.parse('2026-12-31T20:10:00+08:00'), 7 * 24 * 3600 * 1000 - 10 * 60 * 1000)

    const e = addPending(root, { title: '过期挂念', sourceEventId: 'r3', remindAt: '2026-12-31T20:00:00+08:00', expireAt: '2026-12-31T21:00:00+08:00' }, { now })
    assert.throws(() => markPendingReminded(root, { id: e.id }, { now: T('2026-12-31T21:00:00+08:00') }), /已过有效期/)

    const v = addPending(root, { title: '不想跟的事', sourceEventId: 'r4' }, { now })
    const voided = voidPending(root, { id: v.id, reason: '他说明天再说也别问了' }, { now: T('2026-12-31T20:30:00+08:00') })
    assert.equal(voided.record.status, 'closed')
    assert.equal(voided.record.intentState, 'void')
    assert.equal(voided.record.voidReason, '他说明天再说也别问了')
    assert.match(voided.record.result, /^作废：/)
    assert.equal(listPending(root, { status: 'closed', state: 'void' }).some((p) => p.id === v.id), true)
    assert.throws(() => voidPending(root, { id: v.id, reason: '重复' }), /已了结或已作废/)
    assert.throws(() => closePending(root, { id: v.id, result: '再关' }), /只有 open/)
    assert.throws(() => voidPending(root, { id: d.id, reason: '' }), /reason 必填/)
  })

  ok('21.5 了结写 done + 结果证据；召回与自动注入带状态，已提过的不再标可提', () => {
    const root = freshRoot('recall')
    const now = T('2026-12-31T19:00:00+08:00')
    const ready = addPending(root, { title: '问问他到家没', sourceEventId: 'c1', intentState: 'ready', evidence: '他自己说八点到', clues: ['到家'] }, { now })
    const waiting = addPending(root, { title: '还没到点的事', sourceEventId: 'c2', remindAt: '2026-12-31T22:00:00+08:00', clues: ['到家'] }, { now })
    const r = recall(root, { text: '到家了吗', now, topK: 2, cfg: { recallEngine: 'keyword', recallCooldownMinutes: 0 } })
    const gotReady = r.pendingOpen.find((p) => p.id === ready.id)
    assert.equal(gotReady.intentState, 'ready')
    assert.equal(gotReady.stateLabel, '可提')
    assert.equal(gotReady.reminderDue, true)
    assert.equal(r.pendingOpen.find((p) => p.id === waiting.id).stateLabel, '等待中')
    const text1 = buildAutoRecallContext(root, { recallEngine: 'keyword', recallCooldownMinutes: 0 }, '到家了吗', { now })
    assert.match(text1, /问问他到家没｜可提｜/)
    assert.match(text1, /还没到点的事｜等待中｜/)
    markPendingReminded(root, { id: ready.id }, { now: T('2026-12-31T19:05:00+08:00') })
    const text2 = buildAutoRecallContext(root, { recallEngine: 'keyword', recallCooldownMinutes: 0 }, '到家了吗', { now: T('2026-12-31T19:06:00+08:00') })
    assert.match(text2, /问问他到家没｜可提（已提过，等回应）｜/)

    const closed = closePending(root, { id: waiting.id, result: '后来补问了，已到家', resultEvidence: '他 22:30 回的消息', remember: false }, { now: T('2026-12-31T22:30:00+08:00') })
    assert.equal(closed.record.intentState, 'done')
    assert.equal(closed.record.resultEvidence, '他 22:30 回的消息')
    assert.equal(pendingView(closed.record, T('2026-12-31T22:31:00+08:00')).stateLabel, '已了结')
    const closedList = listPending(root, { status: 'closed', now: T('2026-12-31T22:31:00+08:00') })
    assert.equal(closedList.length, 1)
    assert.equal(pendingView(closedList[0], T('2026-12-31T22:31:00+08:00')).state, undefined)
    assert.equal(pendingState(closed.record, T('2026-12-31T22:31:00+08:00')), 'done')
  })

  await okAsync('21.6 工具层：挂念六件套注册、可记计划/看状态/提醒/作废/回写', async () => {
    const root = freshRoot('tools')
    const mod = await import('../index.js')
    const tools = new Map()
    const ctx = { tools: { register: (t) => tools.set(t.name, t) }, systemPrompt: { section: () => () => {} } }
    mod.apply(ctx, { root })
    for (const n of ['memory_pending_add', 'memory_pending_list', 'memory_pending_update', 'memory_pending_remind', 'memory_pending_close', 'memory_pending_void']) {
      assert.equal(tools.has(n), true, `缺少工具 ${n}`)
    }
    const future = new Date(Date.now() + 3600_000).toISOString()
    const add = await tools.get('memory_pending_add').execute({ title: '工具里记的挂念', sourceEventId: 'tool:1', remindAt: future, repeat: 'once', evidence: '他说八点' })
    assert.match(add.text, /已记挂念：pend-/)
    assert.match(add.text, /状态：等待中/)
    const id = /已记挂念：(pend-[^\n]+)/.exec(add.text)[1]
    const list1 = await tools.get('memory_pending_list').execute({ status: 'all' })
    assert.match(list1.text, /\[open\]/)
    assert.match(list1.text, /等待中/)
    const upd = await tools.get('memory_pending_update').execute({ id, intentState: 'ready', remindAt: '' })
    assert.match(upd.text, /已更新挂念/)
    assert.match(upd.text, /状态：可提/)
    assert.match(upd.text, /可以提/)
    const list2 = await tools.get('memory_pending_list').execute({ state: 'ready' })
    assert.match(list2.text, /工具里记的挂念/)
    const rem = await tools.get('memory_pending_remind').execute({ id })
    assert.match(rem.text, /已记提醒发出/)
    assert.match(rem.text, /仍是 open，可提/)
    const rem2 = await tools.get('memory_pending_remind').execute({ id })
    assert.match(rem2.text, /不重复刷/)
    const close = await tools.get('memory_pending_close').execute({ id, result: '问过了', resultEvidence: '对话原话', remember: false })
    assert.match(close.text, /已了结挂念/)
    assert.match(close.text, /结果证据：对话原话/)
    const add2 = await tools.get('memory_pending_add').execute({ title: '要作废的挂念', sourceEventId: 'tool:2' })
    const id2 = /已记挂念：(pend-[^\n]+)/.exec(add2.text)[1]
    const vd = await tools.get('memory_pending_void').execute({ id: id2, reason: '不再需要' })
    assert.match(vd.text, /已作废挂念/)
    assert.match(vd.text, /原因：不再需要/)
    const bad = await tools.get('memory_pending_void').execute({ id: id2, reason: '再作废' })
    assert.match(bad.text, /挂念没作废成：/)
  })
} finally {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true })
}

console.log(`\n通过 ${passed} 项`)

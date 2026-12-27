// Step 14 独立小心脏（守护进程 v0.1）测试：只在临时目录跑，不碰真实记忆库。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import {
  initHeart, saveHeartConfig, loadHeartConfig, loadHeartState, applyReflection, pendingWhispers,
  loadWhispers, touchHeartOnUser, installHeart,
} from '../lib/heart.js'
import { runDaemonTick, acquireDaemonLock, daemonStatus, DAEMON_LOCK } from '../lib/heart-daemon.js'
import { loadOutbox, readReceipt, writeReceipt } from '../lib/heart-docket.js'

const mk = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-heartd-' + tag + '-')); ensureRoot(d); return d }
const t0 = new Date(2026, 11, 23, 10, 0, 0)
const at = (min) => new Date(t0.getTime() + min * 60000)
const log = (s) => console.log('  ✓ ' + s)
const roots = []
const baseCfg = {
  enabled: true, engine: 'daemon', tickMinutes: 5, quietStart: '23:30', quietEnd: '07:00',
  nianRatePerHour: 6, nianThreshold: 12, minGapMinutes: 180, maxSpeaksPerDay: 2,
  idleReflectAfterMinutes: 20, idleReflectIntervalMinutes: 180, idleReflectDaily: 3,
  whisperExpireHours: 24, bubbleMaxAgeMinutes: 30,
}

// ---------- 1. 单例锁 ----------
{
  const root = mk('lock'); roots.push(root)
  initHeart(root, { now: t0 })
  const l1 = acquireDaemonLock(root, { now: t0 })
  assert.equal(l1.ok, true)
  assert.throws(() => acquireDaemonLock(root, { now: t0 }), (e) => e && e.code === 'HEARTD_ALREADY_RUNNING')
  const s = daemonStatus(root, { now: t0 })
  assert.equal(s.running, true); assert.equal(s.pid, process.pid)
  l1.release()
  assert.equal(daemonStatus(root, { now: t0 }).running, false)
  // 死进程留下的旧锁自动清理，可重新拿到
  fs.writeFileSync(path.join(root, 'heart', 'heartd.lock'), JSON.stringify({ pid: 2147483646, token: 'stale', startedAt: t0.toISOString() }), 'utf8')
  const l2 = acquireDaemonLock(root, { now: t0 })
  assert.equal(l2.ok, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ...DAEMON_LOCK.split('/')), 'utf8')).pid, process.pid)
  l2.release()
  log('单例锁：第二个拿不到；释放后可用；死进程的旧锁自动清')
}

// ---------- 2. 守护进程纯程序走拍 + 信箱 ----------
{
  const root = mk('daemon'); roots.push(root)
  initHeart(root, { now: t0 })
  const cfg = saveHeartConfig(root, baseCfg)
  assert.equal(cfg.engine, 'daemon'); assert.equal(cfg.bubbleMaxAgeMinutes, 30)

  let r = runDaemonTick({ root, now: at(10) })
  assert.equal(r.action, 'idle:not_idle_enough')
  assert.equal(r.state.nian, 1)
  assert.equal(loadOutbox(root).requests.length, 0)

  r = runDaemonTick({ root, now: at(25) })
  assert.equal(r.state.nian, 2.5)
  assert.equal(r.action, 'reflect-queued')
  let ob = loadOutbox(root)
  assert.equal(ob.requests.length, 1)
  assert.equal(ob.requests[0].kind, 'reflect')
  assert.ok(ob.requests[0].prompt.includes('用户'))
  assert.equal(loadHeartState(root).todayReflections, 0, '没收到回执前不假装已经独处过')
  assert.equal(loadHeartState(root).moodNote, '')

  // 窗口还没回执：下一拍不能重复排独处
  r = runDaemonTick({ root, now: at(30) })
  assert.equal(r.action, 'reflect-pending')
  assert.equal(loadOutbox(root).requests.length, 1)
  log('到点只写一张独处请求；等回执期间不重复排、不虚记独处次数')

  // 窗口回执：小模型写的天气与心声
  const reqR = loadOutbox(root).requests[0]
  writeReceipt(root, reqR.id, {
    kind: 'reflect', ok: true, provider: 'fake', model: 'fake-model',
    data: { moodNote: '窗外很静，灯还亮着', whispers: ['等你回来跟我说说天津的风。', '第二条正经心声'] },
    completedAt: at(30).toISOString(),
  })
  r = runDaemonTick({ root, now: at(30) })
  assert.equal(r.skipped, 'not_due')
  assert.equal(r.receipts[0].action, 'reflect-saved')
  assert.equal(loadOutbox(root).requests.length, 0)
  let st = loadHeartState(root)
  assert.equal(st.moodNote, '窗外很静，灯还亮着')
  assert.equal(st.todayReflections, 1)
  assert.equal(st.zan, 2)
  assert.equal(pendingWhispers(root).length, 2)
  log('独处回执由守护进程单点落账：天气、心声、攒数都对')

  // 2小时后念够了，但心声已经放了90分钟 > bubbleMaxAge 30：不翻旧账、不排队
  r = runDaemonTick({ root, now: at(120) })
  assert.equal(r.state.nian, 12)
  assert.equal(r.action, 'speak-no-fresh-whisper')
  assert.equal(loadOutbox(root).requests.length, 0)
  assert.equal(loadHeartState(root).todaySpoke, 0)

  // 刚攒的新心声只等10分钟：够格才排一张 speak 请求
  const applied = applyReflection(root, { moodNote: '夜深了一点，风也轻', whispers: ['想跟他说一句晚安。'] }, { now: at(110) })
  const freshId = applied.added[0].id
  r = runDaemonTick({ root, now: at(125) })
  assert.equal(r.action, 'speak-queued')
  ob = loadOutbox(root)
  assert.equal(ob.requests.length, 1)
  const reqS = ob.requests[0]
  assert.equal(reqS.kind, 'speak'); assert.equal(reqS.whisperId, freshId)
  assert.ok(reqS.prompt.includes('想跟他说一句晚安。'), '气泡提示应带上那句心声')
  assert.equal(loadHeartState(root).pendingReply, false, '还没送出去不能先记成等回话')
  assert.equal(loadHeartState(root).todaySpoke, 0)
  assert.equal(loadWhispers(root).find((w) => w.id === freshId).status, 'pending')
  log('过老的心声不排队；只有新攒的心声才可排队；排队不等于已送出')

  // 窗口回执“已递出”：这时才记今天说了一次、等他回话、心声改 said
  const deliveredAt = at(125.5)
  writeReceipt(root, reqS.id, { kind: 'speak', ok: true, agentId: 'main-1', messageId: 'm-1', completedAt: deliveredAt.toISOString() })
  r = runDaemonTick({ root, now: at(126) })
  assert.equal(r.receipts[0].action, 'speak-delivered')
  st = loadHeartState(root)
  assert.equal(st.pendingReply, true)
  assert.equal(st.todaySpoke, 1)
  assert.equal(st.lastProactiveAt, deliveredAt.toISOString())
  assert.equal(st.lastProactiveWhisperId, freshId)
  assert.equal(loadWhispers(root).find((w) => w.id === freshId).status, 'said')
  assert.equal(loadOutbox(root).requests.length, 0)
  assert.equal(loadHeartState(root).zan, 2, '说出去一条后待说数从3降2')
  log('投递回执才落“说出口”的账：todaySpoke+1、pendingReply=true、心声 said、发出数减少')

  // 他没回话前不再排第二句
  r = runDaemonTick({ root, now: at(130) })
  assert.equal(loadOutbox(root).requests.filter((x) => x.kind === 'speak').length, 0)
  assert.equal(loadHeartState(root).todaySpoke, 1)
  log('等他回话/独处间隔期间不再排第二句')

  const beats = fs.readFileSync(path.join(root, 'heart', 'beats.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
  assert.ok(beats.some((b) => b.type === 'beat' && b.action === 'reflect-queued'))
  assert.ok(beats.some((b) => b.type === 'receipt' && b.action === 'speak-delivered'))
  // 回执处理后再跑，不重复落账
  r = runDaemonTick({ root, now: at(136) })
  assert.equal(loadHeartState(root).todaySpoke, 1)
  fs.rmSync(root + '-receipts-copy', { recursive: true, force: true })
}

// ---------- 3. 窗口离线排队过期：气泡作废、不补发 ----------
{
  const root = mk('expire'); roots.push(root)
  initHeart(root, { now: t0 })
  saveHeartConfig(root, { ...baseCfg, tickMinutes: 1, nianRatePerHour: 120, nianThreshold: 1, minGapMinutes: 0, idleReflectAfterMinutes: 1000 })
  applyReflection(root, { moodNote: '现在', whispers: ['现在想说的一句。'] }, { now: t0 })
  const wh = pendingWhispers(root)[0]
  let r = runDaemonTick({ root, now: at(30) })
  assert.equal(r.action, 'speak-queued')
  const req = loadOutbox(root).requests[0]
  assert.equal(req.whisperId, wh.id)
  // 窗口一整小时不在：请求 30 分钟后过期
  r = runDaemonTick({ root, now: at(61) })
  assert.ok(r.receipts.some((x) => x.action === 'speak-expired'))
  assert.equal(loadOutbox(root).requests.length, 0)
  assert.equal(loadWhispers(root).find((w) => w.id === wh.id).status, 'expired')
  assert.equal(loadHeartState(root).todaySpoke, 0)
  assert.equal(loadHeartState(root).pendingReply, false)
  assert.notEqual(r.action, 'speak-queued')
  log('窗口离线：排队到期自动作废，心声标 expired，不记说出口、不补发')
}

// ---------- 4. 窗口侧借用 DSH 的模型/主会话把活干完（完整闭环） ----------
{
  const root = mk('window'); roots.push(root)
  initHeart(root, { now: t0 })
  saveHeartConfig(root, baseCfg)
  let now = at(25)
  const followups = []
  const agent = {
    id: 'main-1', status: 'idle', session: { header: { origin: 'main' } },
    model: { current: () => ({ provider: 'fake', model: 'fake-model' }) },
    followup(msg) { followups.push(msg) },
  }
  let llmCalls = 0
  const fakeLLM = {
    stream(opts) {
      llmCalls += 1
      assert.equal(opts.provider, 'fake'); assert.equal(opts.model, 'fake-model')
      assert.ok(opts.messages[0].content[0].text.length > 20)
      const raw = '{"moodNote":"窗外很静，灯还亮着","whispers":["等你回来跟我说说天津的风。"]}'
      return (async function* () {
        for (const text of [raw.slice(0, 18), raw.slice(18)]) yield { type: 'text-delta', index: 0, text }
      })()
    },
  }
  const services = {
    agents: { list: () => [agent] }, llm: fakeLLM,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
  }
  const handlers = {}
  const ctx = {
    get: (name) => services[name],
    on: (ev, fn) => { handlers[ev] = fn },
    effect: () => { throw new Error('测试里不该启动真实定时器') },
  }
  const rt = installHeart(ctx, () => ({ root }), { clock: () => now, timer: false })

  let r = runDaemonTick({ root, now })
  assert.equal(r.action, 'reflect-queued')
  let wr = await rt.processDocketOnce()
  assert.equal(wr.processed, 1); assert.equal(llmCalls, 1); assert.equal(followups.length, 0)
  let rec = readReceipt(root, loadOutbox(root).requests[0].id)
  assert.equal(rec.ok, true); assert.equal(rec.kind, 'reflect')
  r = runDaemonTick({ root, now })
  assert.deepEqual(r.receipts.map((x) => x.action), ['reflect-saved'])
  let st = loadHeartState(root)
  assert.equal(st.moodNote, '窗外很静，灯还亮着'); assert.equal(st.todayReflections, 1)
  wr = await rt.processDocketOnce()
  assert.equal(wr.processed, 0); assert.equal(llmCalls, 1, '同一请求不能调用两次模型')
  log('窗口侧：从 outbox 领取独处请求，用 DSH 的 llm 生成天气/心声并写回执；不重复调用')

  applyReflection(root, { moodNote: '夜深了一点，风也轻', whispers: ['想跟他说一句晚安。'] }, { now: at(110) })
  now = at(125)
  r = runDaemonTick({ root, now })
  assert.equal(r.action, 'speak-queued')
  wr = await rt.processDocketOnce()
  assert.equal(wr.processed, 1); assert.equal(followups.length, 1)
  const msg = followups[0]
  assert.equal(msg.role, 'user'); assert.equal(msg.source.kind, 'yu-memory-core'); assert.equal(msg.source.form, 'heart')
  assert.ok(msg.content[0].text.includes('想跟他说一句晚安。'))
  r = runDaemonTick({ root, now: at(126) })
  assert.deepEqual(r.receipts.map((x) => x.action), ['speak-delivered'])
  st = loadHeartState(root)
  assert.equal(st.pendingReply, true); assert.equal(st.todaySpoke, 1)
  assert.equal(loadWhispers(root).find((w) => w.text === '想跟他说一句晚安。').status, 'said')
  wr = await rt.processDocketOnce()
  assert.equal(wr.processed, 0); assert.equal(followups.length, 1, '同一气泡不能递两次')
  log('窗口侧：领取“说话”请求 → 给主会话 followup 一条心话 → 写回执；守护进程落账，不重发')

  // 排队之后、窗口领取之前，他先开口了：气泡作废，不发
  touchHeartOnUser(root, { now: at(140), agentId: 'main-1' })
  saveHeartConfig(root, { nianRatePerHour: 60, nianThreshold: 5, minGapMinutes: 0, maxSpeaksPerDay: 5 })
  applyReflection(root, { moodNote: '又说了一句', whispers: ['想问他到家了没有。'] }, { now: at(260) })
  now = at(280)
  r = runDaemonTick({ root, now })
  assert.equal(r.action, 'speak-queued')
  const pendingReq = loadOutbox(root).requests[0]
  now = at(281)
  touchHeartOnUser(root, { now, agentId: 'main-1' })
  wr = await rt.processDocketOnce()
  assert.equal(wr.processed, 1)
  const staleRec = readReceipt(root, pendingReq.id)
  assert.equal(staleRec.ok, false); assert.equal(staleRec.code, 'stale')
  assert.equal(followups.length, 1, '他已经开口 → 窗口不该再发旧气泡')
  r = runDaemonTick({ root, now: at(282) })
  assert.ok(r.receipts.some((x) => x.action === 'speak-stale-dropped'))
  assert.equal(loadHeartState(root).todaySpoke, 1)
  assert.equal(loadWhispers(root).find((w) => w.text === '想问他到家了没有。').status, 'expired')
  log('排队后他已经开口：窗口不送、气泡标 expired、不增加说出口次数')
}

for (const d of roots) fs.rmSync(d, { recursive: true, force: true })
console.log('Step 14 独立小心脏（守护进程 + 窗口信箱）测试全部通过')

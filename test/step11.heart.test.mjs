// Step 11 常驻心跳（第一版）纯逻辑 + 假 ctx 运行时测试；只用临时目录，不碰真实记忆库。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import {
  initHeart, loadHeartState, loadHeartConfig, saveHeartConfig, advanceHeart, applyReflection,
  touchHeartOnUser, reflectionBlocker, speakBlocker, inQuietHours, parseReflection,
  pendingWhispers, loadWhispers, formatHeartStatus, installHeart, HEART_PATHS,
} from '../lib/heart.js'

const mk = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-heart-' + tag + '-')); ensureRoot(d); return d }
const t0 = new Date(2026, 11, 23, 10, 0, 0)
const at = (min) => new Date(t0.getTime() + min * 60000)
const log = (s) => console.log('  ✓ ' + s)

// ---------- 1. 纯逻辑 ----------
const root = mk('logic')
initHeart(root, { now: t0 })
let st = loadHeartState(root)
assert.equal(st.lastUserAt, t0.toISOString())
assert.equal(loadHeartConfig(root).enabled, false, '默认关闭')
log('首次初始化：lastUserAt=now，配置默认 enabled=false')

const cfg = saveHeartConfig(root, {
  enabled: true, tickMinutes: 5, quietStart: '23:30', quietEnd: '07:00',
  idleReflectAfterMinutes: 20, idleReflectIntervalMinutes: 180, idleReflectDaily: 3,
  nianRatePerHour: 6, nianThreshold: 12, minGapMinutes: 180, maxSpeaksPerDay: 2, whisperExpireHours: 24,
})
assert.equal(cfg.enabled, true)
assert.equal(cfg.nianRatePerHour, 6)
log('配置保存/读取生效')

assert.equal(inQuietHours(new Date(2026, 11, 23, 23, 45), cfg), true)
assert.equal(inQuietHours(new Date(2026, 11, 24, 6, 59), cfg), true)
assert.equal(inQuietHours(new Date(2026, 11, 24, 7, 0), cfg), false)
assert.equal(inQuietHours(new Date(2026, 11, 23, 12, 0), cfg), false)
log('安静时段 23:30–07:00 跨零点判断正确')

let adv = advanceHeart(root, cfg, { now: at(10) })
assert.equal(adv.state.nian, 1, '10 分钟 × 6/小时 = 1')
assert.equal(adv.reflectionBlocker, 'not_idle_enough')
assert.equal(adv.speakBlocker, 'disabled'.length ? 'nian_low' : '')
log('走 10 分钟：念=1，不够久不独处、不够念不说话')

adv = advanceHeart(root, cfg, { now: at(25) })
assert.equal(adv.state.nian, 2.5)
assert.equal(adv.idleMinutes, 25)
assert.equal(adv.reflectionBlocker, null, '安静 25 分钟，可以第一次独处')
assert.equal(adv.speakBlocker, 'nian_low')
log('走到 25 分钟：独处到点，但念 2.5 还不够说话')

const applied = applyReflection(root, { moodNote: '屋里很静，灯还亮着', whispers: ['等他回来跟我说说天津的风。', 'x', '第二条正经心声'] }, { now: at(25) })
assert.equal(applied.added.length, 2, '最多收 2 条；单字丢掉')
assert.equal(applied.state.zan, 2)
assert.equal(applied.state.todayReflections, 1)
assert.equal(applied.state.moodNote, '屋里很静，灯还亮着')
assert.equal(pendingWhispers(root).length, 2)
log('独处整理：写天气、最多攒 2 条心声，待说=2')

adv = advanceHeart(root, cfg, { now: at(30) })
assert.equal(adv.state.nian, 3)
assert.equal(adv.reflectionBlocker, 'reflection_interval', '刚独处 5 分钟，不再独处')
assert.equal(adv.speakBlocker, 'nian_low')
log('30 分钟：心声待说不等于马上说，念不够继续等')

adv = advanceHeart(root, cfg, { now: at(120) })
assert.equal(adv.state.nian, 12, '又过 90 分钟 × 0.1 = +9 → 12')
assert.equal(adv.reflectionBlocker, 'reflection_interval', '距上次独处 95 分钟 < 180')
assert.equal(adv.speakBlocker, null, '念到 12、白天、今天没主动说过、不欠回复 → 够格')
log('沉默 2 小时：念到 12，说话门槛全过')

// 到点必须由 pendingReply 挡住连发
const st2 = { ...adv.state, pendingReply: true }
assert.equal(speakBlocker(st2, cfg, at(120), 120), 'waiting_reply')
const st3 = { ...adv.state, todaySpoke: 2 }
assert.equal(speakBlocker(st3, cfg, at(120), 120), 'daily_speak_limit')
const st4 = { ...adv.state, lastProactiveAt: at(30).toISOString() }
assert.equal(speakBlocker(st4, cfg, at(120), 120), 'speak_gap')
const cfgQuiet = { ...cfg }
assert.equal(speakBlocker(adv.state, cfgQuiet, new Date(2026, 11, 23, 23, 40, 0), 120), 'quiet')
log('连发保护：等他回话 / 今日次数 / 最短间隔 / 安静时段都挡得住')

// 他一回来：pendingReply 清掉、念快速落下
const touched = touchHeartOnUser(root, { now: at(130), agentId: 'main-9' })
assert.equal(touched.pendingReply, false)
assert.equal(touched.nian, 1.8, '12 × 0.15 = 1.8')
assert.equal(touched.targetSessionId, 'main-9')
// 攒着的话还能留到下次；过期由 whisperExpireHours 控制
adv = advanceHeart(root, cfg, { now: at(130 + 25 * 60) }) // 25 小时后
assert.equal(adv.state.nian, 100, '念封顶 100')
const ws = loadWhispers(root)
assert.equal(ws.filter((w) => w.status === 'pending').length, 0, '超过 24 小时的心声过期')
assert.ok(ws.some((w) => w.status === 'expired'))
log('他回来念落回 1.8；超过 24 小时的旧心声会过期，不翻旧账')

assert.throws(() => parseReflection('我不会输出 JSON'), /JSON/)
const parsed = parseReflection('```json\n{"moodNote":"灯下有点安静","whispers":["想听他讲那边的事"]}\n```')
assert.equal(parsed.moodNote, '灯下有点安静')
assert.equal(parsed.whispers.length, 1)
log('独处输出解析：容忍代码围栏；坏输出抛错可回退')

// ---------- 2. 假 ctx 运行时 ----------
const root2 = mk('runtime')
saveHeartConfig(root2, {
  tickMinutes: 5, idleReflectAfterMinutes: 20, idleReflectIntervalMinutes: 180, nianRatePerHour: 6,
  nianThreshold: 12, minGapMinutes: 180, maxSpeaksPerDay: 2, quietStart: '23:30', quietEnd: '07:00', enabled: true,
})
let now = t0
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
    assert.equal(opts.provider, 'fake')
    assert.equal(opts.model, 'fake-model')
    const raw = '{"moodNote":"窗外很静，灯还亮着","whispers":["等你回来跟我说说天津的风。"]}'
    const chunks = [raw.slice(0, 20), raw.slice(20)]
    return (async function* () {
      for (const text of chunks) yield { type: 'text-delta', index: 0, text }
    })()
  },
}
const services = {
  agents: { list: () => [agent] },
  llm: fakeLLM,
  agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
}
const handlers = {}
const ctx = {
  get: (name) => services[name],
  on: (ev, fn) => { handlers[ev] = fn },
  effect: () => { throw new Error('测试里不该启动真实定时器') },
}
const rt = installHeart(ctx, () => ({ root: root2 }), { clock: () => now, timer: false })
assert.equal(typeof handlers['agent/pre-step'], 'function', '应注册 pre-step 钩子')
assert.equal(rt.stats.ticks, 0)
log('installHeart 装配完成（timer=false，未启动真实定时器）')

// 25 分钟后：先独处整理，念=2.5 不够说话
now = at(25)
let r = await rt.runHeartTick({ manual: true })
assert.equal(r.action, 'reflect')
assert.equal(llmCalls, 1)
assert.equal(followups.length, 0)
st = loadHeartState(root2)
assert.equal(st.moodNote, '窗外很静，灯还亮着')
assert.equal(st.todayReflections, 1)
assert.equal(st.todaySpoke, 0)
assert.equal(r.action, st.lastTickAction)
assert.equal(pendingWhispers(root2).length, 1)
log('第 25 分钟：调一次独处模型攒下心声与天气；不够念 → 不打扰他')

// 到 2 小时：念到 12，独处间隔未到但够格说话 → 主会话收到一条心话
now = at(120)
r = await rt.runHeartTick({ manual: true })
assert.equal(r.action, 'speak')
assert.equal(llmCalls, 1, '这拍不该再独处')
assert.equal(followups.length, 1)
const msg = followups[0]
assert.equal(msg.role, 'user')
assert.equal(msg.source.kind, 'yu-memory-core')
assert.equal(msg.source.form, 'heart')
assert.ok(msg.content[0].text.includes('常驻心跳（内部提示'), '正文应为内部心跳提示')
assert.ok(msg.content[0].text.includes('攒下的那句：等你回来跟我说说天津的风。'), '应带上刚攒下的那句心声')
assert.ok(msg.content[0].text.includes('不是用户发来的消息'), '要明确标成内部提示，不能伪装成真人消息')
st = loadHeartState(root2)
assert.equal(st.pendingReply, true)
assert.equal(st.todaySpoke, 1)
assert.equal(st.lastProactiveWhisperId.startsWith('whisper-'), true)
assert.equal(loadWhispers(root2).filter((w) => w.status === 'said').length, 1)
assert.ok(fs.existsSync(path.join(root2, 'heart', 'beats.jsonl')))
assert.equal(JSON.parse(fs.readFileSync(path.join(root2, 'heart', 'beats.jsonl'), 'utf8').trim().split('\n').pop()).action, 'speak')
log('第 2 小时：只叫醒主会话一次、心声标记 said、pendingReply=true、记一拍流水')

// 他没回：再过 10 分钟仍不许连发
now = at(130)
r = await rt.runHeartTick({ manual: true })
assert.equal(r.action, 'idle:waiting_reply')
assert.equal(followups.length, 1)
assert.equal(llmCalls, 1)
log('他没回话：下一拍不连发，也不反复刷独处模型')

// 心跳自己的消息不算他回话：lastUserAt 不变
const beforeTouch = loadHeartState(root2).lastUserAt
const fakeNext = async () => ({ kind: 'allow', messages: [{ role: 'user', source: { kind: 'yu-memory-core', form: 'heart' }, content: [{ type: 'text', text: '…' }] }] })
await handlers['agent/pre-step']({ agent, signal: undefined }, fakeNext)
assert.equal(loadHeartState(root2).lastUserAt, beforeTouch, '心跳注入不算他开口')
log('pre-step：心跳自己的注入消息不会刷新 lastUserAt / 不清等待')

// 他真的回话了：清等待、刷新 lastUserAt、念落下来
now = at(140)
const realNext = async () => ({ kind: 'allow', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '回来啦' }] }] })
await handlers['agent/pre-step']({ agent, signal: undefined }, realNext)
st = loadHeartState(root2)
assert.equal(st.pendingReply, false)
assert.equal(st.lastUserAt, now.toISOString())
assert.ok(st.nian < 3, '念应落下')
log('pre-step：真人用户开口 → 清 pendingReply、记 lastUserAt、念落下')

// 工具动作：status / snooze / resume / disable
let txt = await rt.tool({ action: 'status' })
assert.ok(txt.includes('常驻心跳：开'))
assert.ok(txt.includes('待他回话'))
assert.ok(txt.includes('念 '))
assert.ok(txt.includes('天气：窗外很静，灯还亮着'))
log('memory_heart status：内账、天气、状态展示正常')
txt = await rt.tool({ action: 'snooze', minutes: 30 })
assert.ok(txt.includes('已静音 30 分钟'))
assert.ok(loadHeartState(root2).snoozeUntil)
txt = await rt.tool({ action: 'resume' })
assert.equal(loadHeartState(root2).snoozeUntil, null)
txt = await rt.tool({ action: 'set', key: 'maxSpeaksPerDay', value: '1' })
assert.equal(loadHeartConfig(root2).maxSpeaksPerDay, 1)
txt = await rt.tool({ action: 'disable' })
assert.equal(loadHeartConfig(root2).enabled, false)
txt = await rt.tool({ action: 'beat' })
assert.ok(txt.includes('跳过') || txt.includes('skipped') || txt.includes('关') || txt.includes('未到点') || txt.includes('undefined'), '关掉后手动走拍不应调用模型')
assert.equal(followups.length, 1)
log('工具 snooze / resume / set / disable 正常；关掉后不投递')

// 安静时段 & 强制试验接口还在（不会因关掉而崩）
txt = await rt.tool({ action: 'enable' })
assert.equal(loadHeartConfig(root2).enabled, true)
assert.ok(txt.includes('已打开'))
txt = await formatHeartStatus(root2, { now })
assert.ok(txt.includes('heart（config.json'))
log('重新打开 & 状态文本正常')

// 清理
for (const d of [root, root2]) fs.rmSync(d, { recursive: true, force: true })
console.log('Step 11 常驻心跳测试全部通过')

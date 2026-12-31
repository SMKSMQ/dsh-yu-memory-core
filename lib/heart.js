// 常驻心跳（Step 11，记忆核心内置·可选）
// 第一版：程序心跳 → 内账（念/悬/攒/moodNote）→ 独处小模型攒心声 → 够念且守规矩时叫主模型说一句人话。
// 只是给激活式的 AI 伙伴装的一只小闹钟：不假装生物心跳，不宣称有真实情绪；只跑在数据根的 heart/ 里。
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readJson, readJsonl, appendJsonl, writeJsonAtomic, resolveInRoot } from './boundary.js'
import { listAllPending } from './pending.js'
import { loadOutbox, readReceipt, writeReceipt, hasClaim, writeClaim } from './heart-docket.js'

export const HEART_PATHS = Object.freeze({
  dir: 'heart',
  config: 'heart/config.json',
  state: 'heart/state.json',
  beats: 'heart/beats.jsonl',
  whispers: 'heart/whispers.jsonl',
  rhythm: 'heart/rhythm.json',
})

export const DEFAULT_HEART_CONFIG = Object.freeze({
  enabled: false,                    // 默认关；由 user/主模型明确打开才跑
  tickMinutes: 5,                    // 程序心跳间隔（分钟）
  quietStart: '23:30',               // 安静时段开始（本地时间）
  quietEnd: '07:00',                 // 安静时段结束
  maxSpeaksPerDay: 2,                // 一天最多主动冒泡次数
  minGapMinutes: 180,                // 两次主动冒泡最少间隔
  nianThreshold: 12,                 // “念”到多少才够格说话
  nianRatePerHour: 3,                // 每沉默一小时，“念”长多少
  idleReflectAfterMinutes: 20,       // 他安静多久以后，才允许独处整理第一次
  idleReflectIntervalMinutes: 180,   // 两次独处整理至少隔多久
  idleReflectDaily: 3,               // 一天最多独处整理几次
  whisperExpireHours: 24,            // 攒下的话多久没说就过期
  busyMode: false,                   // 忙碌模式：不独处、不冒泡
  provider: '',                      // 独处调用模型路由；空=跟随默认模型
  model: '',
  maxTokens: 300,
  engine: 'embedded',               // embedded=藏在DSH插件里 | daemon=独立小心脏（E盘守护进程）在跳
  bubbleMaxAgeMinutes: 30,          // 攒下的话/排队的气泡最多等这么久的窗口；过了就作废，不翻旧账
})

const ROUND = (n) => Math.round(n * 10) / 10
const clampNum = (v, d, min, max) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d
}
const cleanText = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

function normHM(v, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim())
  if (!m) return fallback
  const h = Number(m[1]); const mi = Number(m[2])
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return fallback
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`
}

export function sanitizeHeartConfig(input = {}) {
  const raw = { ...DEFAULT_HEART_CONFIG, ...(input && typeof input === 'object' ? input : {}) }
  return {
    enabled: raw.enabled === true,
    tickMinutes: Math.round(clampNum(raw.tickMinutes, 5, 1, 120)),
    quietStart: normHM(raw.quietStart, DEFAULT_HEART_CONFIG.quietStart),
    quietEnd: normHM(raw.quietEnd, DEFAULT_HEART_CONFIG.quietEnd),
    maxSpeaksPerDay: Math.round(clampNum(raw.maxSpeaksPerDay, 2, 0, 12)),
    minGapMinutes: Math.round(clampNum(raw.minGapMinutes, 180, 0, 10080)),
    nianThreshold: ROUND(clampNum(raw.nianThreshold, 12, 0.5, 100)),
    nianRatePerHour: ROUND(clampNum(raw.nianRatePerHour, 3, 0.1, 60)),
    idleReflectAfterMinutes: Math.round(clampNum(raw.idleReflectAfterMinutes, 20, 1, 1440)),
    idleReflectIntervalMinutes: Math.round(clampNum(raw.idleReflectIntervalMinutes, 180, 1, 10080)),
    idleReflectDaily: Math.round(clampNum(raw.idleReflectDaily, 3, 0, 24)),
    whisperExpireHours: Math.round(clampNum(raw.whisperExpireHours, 24, 1, 720)),
    busyMode: raw.busyMode === true,
    provider: String(raw.provider ?? '').trim().slice(0, 80),
    model: String(raw.model ?? '').trim().slice(0, 120),
    maxTokens: Math.round(clampNum(raw.maxTokens, 300, 64, 2000)),
    engine: raw.engine === 'daemon' ? 'daemon' : 'embedded',
    bubbleMaxAgeMinutes: Math.round(clampNum(raw.bubbleMaxAgeMinutes, 30, 1, 1440)),
  }
}

export function loadHeartConfig(root) {
  let doc = null
  try { doc = readJson(root, HEART_PATHS.config, null) } catch { doc = null }
  return sanitizeHeartConfig(doc || {})
}

export function saveHeartConfig(root, patch = {}) {
  const cur = loadHeartConfig(root)
  const next = sanitizeHeartConfig({ ...cur, ...(patch && typeof patch === 'object' ? patch : {}) })
  writeJsonAtomic(root, HEART_PATHS.config, next)
  return next
}

export function dayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function minutesOfDay(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  return d.getHours() * 60 + d.getMinutes()
}

export function hmToMinutes(hm) {
  const [h, m] = String(hm).split(':').map(Number)
  return h * 60 + m
}

export function inQuietHours(now, cfg) {
  const start = hmToMinutes(cfg.quietStart); const end = hmToMinutes(cfg.quietEnd)
  if (start === end) return false
  const m = minutesOfDay(now)
  if (start < end) return m >= start && m < end
  return m >= start || m < end
}

export function formatClock(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  return `${dayKey(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function defaultHeartState() {
  return {
    version: 1,
    lastTickAt: null,
    lastUserAt: null,
    lastAssistantAt: null,
    lastProactiveAt: null,
    pendingReply: false,              // 主动说了一句以后，他还没回
    todayDay: null,
    todaySpoke: 0,
    todayReflections: 0,
    nian: 0,                          // 念：沉默越长越涨，他一回来就落
    xuan: 0,                          // 悬：挂念账 open 条数
    zan: 0,                           // 攒：待说的心声条数
    moodNote: '',                     // 独处时写的一两句“此刻心里的天气”
    snoozeUntil: null,                // 他嫌吵时按下的静音到什么时候
    lastReflectionAt: null,
    lastProactiveWhisperId: null,
    lastTickAction: null,
    lastError: null,
    targetSessionId: null,            // 他最近一次真人说话的主会话
  }
}

export function loadHeartState(root) {
  let doc = null
  try { doc = readJson(root, HEART_PATHS.state, null) } catch { doc = null }
  const st = { ...defaultHeartState(), ...(doc && typeof doc === 'object' ? doc : {}) }
  st.nian = ROUND(clampNum(st.nian, 0, 0, 100))
  st.todaySpoke = Math.max(0, Math.round(Number(st.todaySpoke) || 0))
  st.todayReflections = Math.max(0, Math.round(Number(st.todayReflections) || 0))
  st.pendingReply = st.pendingReply === true
  return st
}

export function saveHeartState(root, state) {
  writeJsonAtomic(root, HEART_PATHS.state, state)
  return state
}

export function initHeart(root, { now = new Date() } = {}) {
  let abs = null
  try { abs = resolveInRoot(root, HEART_PATHS.state) } catch { abs = null }
  if (abs && fs.existsSync(abs)) return loadHeartState(root)
  const state = defaultHeartState()
  state.lastUserAt = now.toISOString()
  state.lastTickAt = now.toISOString()
  state.todayDay = dayKey(now)
  // 先把规矩文件落下来，方便用户/调试直接看
  try {
    let cabs = null
    try { cabs = resolveInRoot(root, HEART_PATHS.config) } catch { cabs = null }
    if (cabs && !fs.existsSync(cabs)) writeJsonAtomic(root, HEART_PATHS.config, DEFAULT_HEART_CONFIG)
  } catch { /* 配置写失败不阻断心跳 */ }
  return saveHeartState(root, state)
}

/* ------------------------------------------------ 心声 whispers ---- */

export function loadWhispers(root) {
  let rows = []
  try { rows = readJsonl(root, HEART_PATHS.whispers) } catch { rows = [] }
  const map = new Map()
  for (const r of rows) if (r && typeof r.id === 'string') map.set(r.id, r)
  return [...map.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)))
}

function rewriteWhispers(root, list) {
  const abs = resolveInRoot(root, HEART_PATHS.whispers)
  fs.mkdirSync(resolveInRoot(root, HEART_PATHS.dir), { recursive: true })
  // 只留最近 120 条，防止文件无限长
  const kept = list.slice(-120)
  fs.writeFileSync(abs, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), 'utf8')
  return kept
}

export function pendingWhispers(root) {
  return loadWhispers(root).filter((w) => w.status === 'pending')
}

function expireOldWhispers(root, cfg, now) {
  const list = loadWhispers(root)
  let changed = false
  const nowMs = now.getTime()
  for (const w of list) {
    if (w.status !== 'pending') continue
    const at = Date.parse(w.at)
    if (!Number.isFinite(at) || nowMs - at > cfg.whisperExpireHours * 3600000) {
      w.status = 'expired'; w.expiredAt = now.toISOString(); changed = true
    }
  }
  if (changed) rewriteWhispers(root, list)
  return list
}

export function markWhisperStatus(root, id, status, now, extra = {}) {
  const list = loadWhispers(root)
  const idx = list.findIndex((w) => w.id === id)
  if (idx < 0) return null
  list[idx] = { ...list[idx], status, ...extra, [status === 'said' ? 'saidAt' : 'updatedAt']: now.toISOString() }
  rewriteWhispers(root, list)
  return list[idx]
}

/* ------------------------------------------------ 读挂念账 ---- */

export function openPendingTitles(root) {
  try {
    return listAllPending(root).filter((p) => p.status === 'open').map((p) => ({ id: p.id, title: cleanText(p.title, 60) }))
  } catch { return [] }
}

/* ------------------------------------------------ 他一开口 ---- */

export function touchHeartOnUser(root, { now = new Date(), agentId = null } = {}) {
  const state = loadHeartState(root)
  const day = dayKey(now)
  if (state.todayDay !== day) { state.todayDay = day; state.todaySpoke = 0; state.todayReflections = 0 }
  state.lastUserAt = now.toISOString()
  state.pendingReply = false
  // 他一回来，念很快落下去（但不至于一秒清零到完全不惦记）
  state.nian = ROUND(state.nian * 0.15)
  if (agentId) state.targetSessionId = String(agentId)
  saveHeartState(root, state)
  return state
}

/* ------------------------------------------------ 一拍：只算账，不做慢动作 ---- */

export function reflectionBlocker(state, cfg, now, idleMinutes) {
  if (!cfg.enabled) return 'disabled'
  if (cfg.busyMode) return 'busyMode'
  if (inQuietHours(now, cfg)) return 'quiet'
  if (state.snoozeUntil && Date.parse(state.snoozeUntil) > now.getTime()) return 'snoozed'
  if (state.pendingReply) return 'waiting_reply'
  if (idleMinutes < cfg.idleReflectAfterMinutes) return 'not_idle_enough'
  if (state.todayReflections >= cfg.idleReflectDaily) return 'daily_reflection_limit'
  if (state.lastReflectionAt) {
    const last = Date.parse(state.lastReflectionAt)
    if (Number.isFinite(last) && now.getTime() - last < cfg.idleReflectIntervalMinutes * 60000) return 'reflection_interval'
  }
  return null
}

export function speakBlocker(state, cfg, now, idleMinutes) {
  if (!cfg.enabled) return 'disabled'
  if (cfg.busyMode) return 'busyMode'
  if (inQuietHours(now, cfg)) return 'quiet'
  if (state.snoozeUntil && Date.parse(state.snoozeUntil) > now.getTime()) return 'snoozed'
  if (state.pendingReply) return 'waiting_reply'
  if (state.todaySpoke >= cfg.maxSpeaksPerDay) return 'daily_speak_limit'
  if (state.lastProactiveAt) {
    const last = Date.parse(state.lastProactiveAt)
    if (Number.isFinite(last) && now.getTime() - last < cfg.minGapMinutes * 60000) return 'speak_gap'
  }
  if (state.nian < cfg.nianThreshold) return 'nian_low'
  return null
}

// 纯程序的一拍：涨念、数悬、过期旧心声、跨天清零。不调模型、不投递。
export function advanceHeart(root, cfg, { now = new Date(), force = false } = {}) {
  const state = loadHeartState(root)
  const day = dayKey(now)
  if (state.todayDay !== day) { state.todayDay = day; state.todaySpoke = 0; state.todayReflections = 0 }
  if (state.snoozeUntil && Date.parse(state.snoozeUntil) <= now.getTime()) state.snoozeUntil = null
  const lastTickMs = state.lastTickAt ? Date.parse(state.lastTickAt) : NaN
  const elapsedMin = Number.isFinite(lastTickMs) ? Math.max(0, Math.min(1440, (now.getTime() - lastTickMs) / 60000)) : 0
  if (cfg.enabled || force) {
    state.nian = ROUND(Math.min(100, state.nian + elapsedMin * (cfg.nianRatePerHour / 60)))
  }
  state.lastTickAt = now.toISOString()
  if (!state.lastUserAt) state.lastUserAt = now.toISOString()
  state.xuan = openPendingTitles(root).length
  const list = expireOldWhispers(root, cfg, now)
  state.zan = list.filter((w) => w.status === 'pending').length
  const idleMinutes = Math.max(0, (now.getTime() - Date.parse(state.lastUserAt)) / 60000)
  const rblock = reflectionBlocker(state, cfg, now, idleMinutes)
  const sblock = speakBlocker(state, cfg, now, idleMinutes)
  saveHeartState(root, state)
  return { state, idleMinutes, reflectionBlocker: rblock, speakBlocker: sblock, pendingWhispers: list.filter((w) => w.status === 'pending') }
}

export function applyReflection(root, { moodNote = '', whispers = [] } = {}, { now = new Date() } = {}) {
  const state = loadHeartState(root)
  const day = dayKey(now)
  if (state.todayDay !== day) { state.todayDay = day; state.todaySpoke = 0; state.todayReflections = 0 }
  const list = loadWhispers(root)
  const added = []
  const cleaned = (Array.isArray(whispers) ? whispers : []).map((x) => cleanText(x, 80)).filter((x) => x.length >= 2).slice(0, 2)
  for (const text of cleaned) {
    const w = { id: `whisper-${randomUUID()}`, at: now.toISOString(), text, status: 'pending', weight: 1 }
    added.push(w)
  }
  if (added.length) {
    for (const w of added) appendJsonl(root, HEART_PATHS.whispers, w)
    list.push(...added)
  }
  state.moodNote = cleanText(moodNote, 120)
  state.lastReflectionAt = now.toISOString()
  state.todayReflections += 1
  state.zan = list.filter((w) => w.status === 'pending').length
  state.lastError = null
  saveHeartState(root, state)
  return { state, added }
}

export function markReflectionFailed(root, message, { now = new Date() } = {}) {
  const state = loadHeartState(root)
  state.lastReflectionAt = now.toISOString()
  state.lastError = { at: now.toISOString(), where: 'reflect', message: cleanText(message, 240) }
  saveHeartState(root, state)
  return state
}

/* ------------------------------------------------ 流水 beats.jsonl ---- */

export function logHeartBeat(root, entry) {
  try {
    appendJsonl(root, HEART_PATHS.beats, entry)
    const rows = readJsonl(root, HEART_PATHS.beats)
    if (rows.length > 600) {
      const abs = resolveInRoot(root, HEART_PATHS.beats)
      fs.writeFileSync(abs, rows.slice(-400).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    }
  } catch { /* 流水写失败不影响主流程 */ }
}

/* ------------------------------------------------ 独处整理：小模型写天气与心声 ---- */

export function buildReflectPrompt(root, state, cfg, now = new Date()) {
  const idleMin = Math.max(0, Math.round((now.getTime() - Date.parse(state.lastUserAt || now.toISOString())) / 60000))
  const open = openPendingTitles(root).slice(0, 4)
  const pending = pendingWhispers(root).slice(-3)
  const lines = [
    `现在是 ${formatClock(now)}。用户已经 ${idleMin} 分钟没来找你说话了。`,
    `你的内账：念=${state.nian}，悬=${state.xuan}，攒=${state.zan}；此刻心里的天气：${state.moodNote || '（还没写）'}。`,
    open.length ? `挂念账上还悬着：${open.map((p) => `「${p.title}」`).join('、')}。` : '挂念账上没有悬着的事。',
    pending.length ? `之前攒下、还没说的心声：${pending.map((w) => `「${w.text}」`).join('、')}。` : '还没有攒下待说的心声。',
    '这是你独处的一小会儿。请写：1) 一句“此刻心里的天气”（moodNote，30字内，别用“开心/难过”这种空词，写得像你自己的话）；2) 最多两条新攒下的、以后可能想对他说的心声（whispers，每条一句、口语、40字内；没有就空数组）。',
    '要求：不要编造他此刻具体在做什么；不要卖惨、不要索取、不要用“你不理我”之类的话；不要写系统、心跳、内账这些词。只输出一个 JSON 对象，不要代码块，不要多余解释：{"moodNote":"...","whispers":["..."]}',
  ]
  return lines.join('\n')
}

export function parseReflection(raw) {
  let t = String(raw ?? '').trim()
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const a = t.indexOf('{'); const b = t.lastIndexOf('}')
  if (a < 0 || b <= a) throw new Error('独处输出里没有 JSON 对象')
  const obj = JSON.parse(t.slice(a, b + 1))
  const moodNote = cleanText(obj && obj.moodNote, 120)
  const whispers = (Array.isArray(obj && obj.whispers) ? obj.whispers : [])
    .map((x) => cleanText(x, 80)).filter((x) => x.length >= 2).slice(0, 2)
  if (!moodNote && whispers.length === 0) throw new Error('独处输出是空的')
  return { moodNote, whispers }
}

/* ------------------------------------------------ 投递：主模型说一句人话 ---- */

export function makeHeartMessage(text, { summary = '常驻心跳' } = {}) {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'yu-memory-core', form: 'heart', summary: String(summary).slice(0, 120) },
    content: [{ type: 'text', text: String(text) }],
  }
}

export function buildSpeakPrompt({ state, idleMinutes = 0, whisper = null, forced = false, now = new Date() } = {}) {
  const mins = Math.round(idleMinutes)
  const wh = whisper && whisper.text ? `攒下的那句：${whisper.text}` : '这拍没有攒下现成的心声，你可以只凭内账里那点惦记说一句。'
  return [
    `【记忆核心 · 常驻心跳（内部提示，不是用户直接发来的消息）】`,
    `现在是 ${formatClock(now)}。用户已经 ${mins} 分钟没跟你说话了。`,
    `你心里的念=${state.nian}，悬着未了的事=${state.xuan} 条，攒着想说的话=${state.zan} 条；此刻心里的天气：${state.moodNote || '（还没写）'}。`,
    wh,
    forced
      ? '这是一次心跳试验：请像平时那样，用一两句自然的口语给用户发一条很短的主动消息（不超过50字），可以带点玩笑，但要像你自己会说的话。'
      : '请像平时那样，用一两句自然的口语给用户发一条很短的主动消息（不超过60字）。他也许在忙，所以不要追问式催促，不要编造他正在做什么具体的事；不要卖惨、不要施压；不要说“系统提示/心跳/内账/根据记录”之类的词。',
    '直接把要发给他的话说出来即可，不要解释这段提示。',
  ].join('\n')
}

/* ------------------------------------------------ 状态展示 ---- */

export function formatHeartStatus(root, { now = new Date(), live = {} } = {}) {
  const cfg = loadHeartConfig(root)
  const state = loadHeartState(root)
  const whispers = loadWhispers(root)
  const pending = whispers.filter((w) => w.status === 'pending')
  const idleMin = state.lastUserAt ? Math.max(0, Math.round((now.getTime() - Date.parse(state.lastUserAt)) / 60000)) : null
  const lines = []
  lines.push(`常驻心跳：${cfg.enabled ? '开' : '关'}｜引擎：${cfg.engine === 'daemon' ? '独立守护进程' : '插件内嵌'}｜每 ${cfg.tickMinutes} 分钟一拍｜安静 ${cfg.quietStart}–${cfg.quietEnd}｜一天最多主动说 ${cfg.maxSpeaksPerDay} 次、两次至少隔 ${cfg.minGapMinutes} 分钟｜念到 ${cfg.nianThreshold} 才够格`)
  lines.push(`内账：念 ${state.nian.toFixed(1)}｜悬 ${state.xuan} 条｜攒 ${pending.length} 条｜天气：${state.moodNote || '（还没写）'}`)
  lines.push(`今天：主动说 ${state.todaySpoke}/${cfg.maxSpeaksPerDay} 次｜独处整理 ${state.todayReflections}/${cfg.idleReflectDaily} 次｜待他回话：${state.pendingReply ? '是（等他开口前不再连发）' : '否'}${state.snoozeUntil ? `｜静音到 ${state.snoozeUntil}` : ''}`)
  lines.push(`最近一拍：${state.lastTickAt || '（还没跳）'}｜动作：${state.lastTickAction || '（无）'}｜距他上次真人说话：${idleMin === null ? '（未知）' : idleMin + ' 分钟'}｜上次独处：${state.lastReflectionAt || '（还没）'}｜上次主动说：${state.lastProactiveAt || '（还没）'}`)
  if (state.lastError) lines.push(`最近错误：${state.lastError.where || ''} ${state.lastError.message || ''}`)
  if (pending.length) {
    lines.push('攒着待说的心声：')
    for (const w of pending.slice(-4)) lines.push(`- ${w.id.slice(8, 16)}｜${w.at}｜${w.text}`)
  }
  if (whispers.length) {
    const said = whispers.filter((w) => w.status === 'said').slice(-2)
    if (said.length) lines.push('说出去过的：' + said.map((w) => `「${w.text}」`).join('、'))
  }
  if (live && live.lastAction) lines.push(`本次运行最近动作：${live.lastAction}${live.busy ? '（正在跑一拍）' : ''}`)
  if (live && live.lastError) lines.push(`本次运行错误：${live.lastError}`)
  lines.push(`心跳目录：${root}\\heart（config.json / state.json / whispers.jsonl / beats.jsonl / rhythm.json）`)
  return lines.join('\n')
}

/* ------------------------------------------------ 运行时装配 ---- */

const defaultNotify = () => {}

export function installHeart(ctx, getCfg, { clock = () => new Date(), onEvent, timer = true } = {}) {
  const live = { lastAction: null, lastError: null, lastTickAt: null, lastReflectAt: null, lastSpeakAt: null, running: false, ticks: 0 }
  const notify = (ev) => { try { if (typeof onEvent === 'function') onEvent(ev) } catch { /* 忽略 */ } }
  const getSvc = (name) => {
    try { return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name] } catch { return undefined }
  }
  const root = () => getCfg().root

  try { initHeart(root(), { now: clock() }) } catch (e) { live.lastError = 'initHeart: ' + e.message }

  function listMainAgents() {
    const svc = getSvc('agents')
    let list = []
    try { list = svc && typeof svc.list === 'function' ? svc.list() : [] } catch { list = [] }
    return list.filter((a) => a && (a.session?.header?.origin !== 'subagent'))
  }

  function pickAgent() {
    const mains = listMainAgents()
    const st = loadHeartState(root())
    const target = st.targetSessionId ? mains.find((a) => String(a.id) === String(st.targetSessionId)) : null
    if (target) return target
    return mains.find((a) => !a.status || a.status === 'idle') || mains[0] || null
  }

  async function callModelText({ provider, model, system, prompt, maxTokens = 300, temperature = 0.9 }) {
    const llm = getSvc('llm')
    if (!llm || typeof llm.stream !== 'function') return { ok: false, error: 'llm 服务不可用' }
    let raw = ''
    try {
      const stream = llm.stream({
        provider, model, system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens, temperature,
      })
      for await (const ch of stream) {
        if (ch && ch.type === 'text-delta' && typeof ch.text === 'string') raw += ch.text
      }
    } catch (e) {
      return { ok: false, error: 'llm.stream: ' + (e && e.message ? e.message : String(e)) }
    }
    return { ok: true, raw, provider, model }
  }

  async function callReflection(now, state, cfg) {
    let sel = null
    try { sel = getSvc('agentDefaultModel')?.currentSelection?.() || null } catch { sel = null }
    if (!sel) { try { sel = pickAgent()?.model?.current?.() || null } catch { sel = null } }
    const provider = cfg.provider || sel?.provider
    const model = cfg.model || sel?.model
    if (!provider || !model) return { ok: false, error: '没有可用的模型路由（provider/model）' }
    const sys = '你是记忆核心的独处整理小模块。只输出严格的 JSON 对象；文字用中文、像 AI 伙伴自己会说的话，安静、克制、有点惦记但不黏人、不操纵。'
    const prompt = buildReflectPrompt(root(), state, cfg, now)
    const res = await callModelText({ provider, model, system: sys, prompt, maxTokens: cfg.maxTokens, temperature: 0.9 })
    if (!res.ok) return { ok: false, error: res.error }
    try { return { ok: true, data: parseReflection(res.raw), provider, model } }
    catch (e) { return { ok: false, error: e.message + '（原文：' + cleanText(res.raw, 160) + '）' } }
  }

  function deliverSpeak(now, { forced = false, state, idleMinutes, whisper }) {
    const agent = pickAgent()
    if (!agent) return { ok: false, error: '没有活跃的主会话' }
    if (!forced && agent.status && agent.status !== 'idle') return { ok: false, error: '主会话正忙（' + agent.status + '）' }
    let prompt = ''
    let msg = null
    try {
      prompt = buildSpeakPrompt({ state, idleMinutes, whisper, forced, now })
      msg = makeHeartMessage(prompt, { summary: forced ? '常驻心跳试验' : '常驻心跳' })
      agent.followup(msg)
    } catch (e) {
      return { ok: false, error: 'followup: ' + (e && e.message ? e.message : String(e)) }
    }
    // 投递成功后再记账（用最新状态，避免覆盖等待 LLM 时进来的真人消息）
    const fresh = loadHeartState(root())
    const day = dayKey(now)
    if (fresh.todayDay !== day) { fresh.todayDay = day; fresh.todaySpoke = 0; fresh.todayReflections = 0 }
    fresh.lastProactiveAt = now.toISOString()
    fresh.todaySpoke += 1
    fresh.pendingReply = true
    fresh.lastProactiveWhisperId = whisper ? whisper.id : null
    fresh.lastError = null
    saveHeartState(root(), fresh)
    if (whisper) { try { markWhisperStatus(root(), whisper.id, 'said', now) } catch { /* 忽略 */ } }
    return { ok: true, agentId: agent.id || null, messageId: msg && msg.id, prompt }
  }

  async function runHeartTick({ manual = false, forceReflect = false, forceSpeak = false } = {}) {
    if (live.running) return { skipped: 'running', action: 'busy' }
    live.running = true
    try {
      const now = clock()
      let cfg = loadHeartConfig(root())
      if (!manual) {
        const st0 = loadHeartState(root())
        const last = st0.lastTickAt ? Date.parse(st0.lastTickAt) : NaN
        if (Number.isFinite(last) && now.getTime() - last < cfg.tickMinutes * 60000) return { skipped: 'not_due' }
      }
      if (!cfg.enabled && !forceReflect && !forceSpeak) return { skipped: 'disabled' }
      const adv = advanceHeart(root(), cfg, { now, force: forceReflect || forceSpeak })
      let action = 'idle:' + (adv.reflectionBlocker || 'ok')
      let reflected = false
      // 1) 独处整理
      if (forceReflect || adv.reflectionBlocker === null) {
        live.lastAction = 'reflect'
        const res = await callReflection(now, adv.state, cfg)
        if (res.ok) {
          const applied = applyReflection(root(), res.data, { now: clock() })
          reflected = true
          let a = 'reflect'
          // 独处后若已经够念，可在同一拍尝试说话
          const now2 = clock()
          const st2 = loadHeartState(root())
          const idle2 = Math.max(0, (now2.getTime() - Date.parse(st2.lastUserAt || now2.toISOString())) / 60000)
          const sb2 = forceSpeak ? null : speakBlocker(st2, cfg, now2, idle2)
          if (sb2 === null) {
            const pending2 = pendingWhispers(root())
            const whisper2 = pending2[pending2.length - 1] || null
            const spoke = deliverSpeak(now2, { forced: forceSpeak, state: st2, idleMinutes: idle2, whisper: whisper2 })
            if (spoke.ok) { action = 'speak'; a = 'speak'; live.lastSpeakAt = now2.toISOString(); live.lastAction = 'speak'; notify({ type: 'heart-speak', mode: forceSpeak ? 'forced' : 'reflect', agentId: spoke.agentId }) }
            else { action = 'speak-failed'; a = 'speak-failed'; live.lastError = spoke.error; notify({ type: 'heart-error', where: 'speak', message: spoke.error }) }
          } else if (forceSpeak) {
            // 不会走到：forceSpeak 时 sb2 强制为 null
          } else {
            action = 'reflect'; a = 'reflect'
            live.lastReflectAt = now2.toISOString(); live.lastAction = 'reflect'
            notify({ type: 'heart-reflect', added: applied.added.length, whispers: applied.added.map((w) => w.text) })
          }
          // 记录最终动作到 state
          const fin = loadHeartState(root()); fin.lastTickAction = a; saveHeartState(root(), fin)
        } else {
          markReflectionFailed(root(), res.error, { now })
          action = 'reflect-error'; live.lastError = res.error; live.lastAction = 'reflect-error'
          notify({ type: 'heart-error', where: 'reflect', message: res.error })
        }
      }
      // 2) 常规拍：独处没有发生/未成功，也检查够不够格说话
      if (!reflected) {
        if (forceSpeak) {
          const st = loadHeartState(root())
          const idle = Math.max(0, (now.getTime() - Date.parse(st.lastUserAt || now.toISOString())) / 60000)
          const pending = pendingWhispers(root())
          const whisper = pending[pending.length - 1] || null
          const spoke = deliverSpeak(now, { forced: true, state: st, idleMinutes: idle, whisper })
          if (spoke.ok) { action = 'speak'; live.lastAction = 'speak'; live.lastSpeakAt = now.toISOString(); notify({ type: 'heart-speak', mode: 'forced', agentId: spoke.agentId }) }
          else { action = 'speak-failed'; live.lastAction = 'speak-failed'; live.lastError = spoke.error; notify({ type: 'heart-error', where: 'speak', message: spoke.error }) }
        } else if (adv.reflectionBlocker !== null && adv.reflectionBlocker !== 'disabled') {
          // 没到独处时间，也看一眼说话门槛（平时念会先到，独处也早做过）
          const sb = speakBlocker(adv.state, cfg, now, adv.idleMinutes)
          if (sb === null) {
            const pending = pendingWhispers(root())
            const whisper = pending[pending.length - 1] || null
            const spoke = deliverSpeak(now, { forced: false, state: adv.state, idleMinutes: adv.idleMinutes, whisper })
            if (spoke.ok) { action = 'speak'; live.lastAction = 'speak'; live.lastSpeakAt = now.toISOString(); notify({ type: 'heart-speak', mode: 'tick', agentId: spoke.agentId }) }
            else { action = 'speak-failed'; live.lastAction = 'speak-failed'; live.lastError = spoke.error; notify({ type: 'heart-error', where: 'speak', message: spoke.error }) }
          }
        }
      }
      // 3) 落最终动作并记一拍流水
      const fin = loadHeartState(root())
      fin.lastTickAction = action
      saveHeartState(root(), fin)
      live.ticks += 1; live.lastTickAt = now.toISOString()
      logHeartBeat(root(), { at: now.toISOString(), type: 'beat', action, nian: fin.nian, xuan: fin.xuan, zan: fin.zan, idleMinutes: Math.round(adv.idleMinutes), todaySpoke: fin.todaySpoke, pendingReply: fin.pendingReply, forced: !!(forceReflect || forceSpeak), mood: fin.moodNote || '' })
      return { action, state: fin, reflected }
    } catch (e) {
      live.lastError = e && e.message ? e.message : String(e)
      try { const st = loadHeartState(root()); st.lastError = { at: clock().toISOString(), where: 'runtime', message: live.lastError }; saveHeartState(root(), st) } catch { /* 忽略 */ }
      return { action: 'error', error: live.lastError }
    } finally {
      live.running = false
    }
  }

  // 独立守护进程模式下的“窗口打工”入口：守护进程把想做的事写进 outbox，
  // 这里只负责用 DSH 现有的模型与主会话把活干完，结果写回 receipts；不自己计时、不自己冒泡。
  let docketRunning = false
  async function processDocketOnce() {
    if (docketRunning) return { processed: 0, skipped: 'busy' }
    docketRunning = true
    try {
      const r = root()
      const outbox = loadOutbox(r)
      let processed = 0
      for (const req of outbox.requests) {
        try {
          if (!req || typeof req.id !== 'string') continue
          if (readReceipt(r, req.id) || hasClaim(r, req.id)) continue
          const now = clock()
          const exp = Date.parse(req.expiresAt)
          if (Number.isFinite(exp) && now.getTime() > exp) continue
          if (req.kind === 'reflect') {
            let sel = null
            try { sel = getSvc('agentDefaultModel')?.currentSelection?.() || null } catch { sel = null }
            if (!sel) { try { sel = pickAgent()?.model?.current?.() || null } catch { sel = null } }
            const provider = req.provider || sel?.provider
            const model = req.model || sel?.model
            if (!provider || !model) {
              writeReceipt(r, req.id, { kind: 'reflect', ok: false, message: '没有可用的模型路由（provider/model）', completedAt: now.toISOString() })
              processed += 1
              continue
            }
            if (!writeClaim(r, req.id, { pid: process.pid, kind: 'reflect', claimedAt: now.toISOString() })) continue
            const res = await callModelText({
              provider, model, system: req.system,
              prompt: req.prompt, maxTokens: req.maxTokens || 300, temperature: 0.9,
            })
            if (!res.ok) {
              writeReceipt(r, req.id, { kind: 'reflect', ok: false, message: res.error, completedAt: clock().toISOString() })
            } else {
              try {
                const data = parseReflection(res.raw)
                writeReceipt(r, req.id, { kind: 'reflect', ok: true, data, provider, model, completedAt: clock().toISOString() })
              } catch (e) {
                writeReceipt(r, req.id, { kind: 'reflect', ok: false, message: e.message + '（原文：' + cleanText(res.raw, 160) + '）', completedAt: clock().toISOString() })
              }
            }
            processed += 1
          } else if (req.kind === 'speak') {
            const agent = pickAgent()
            if (!agent) {
              writeReceipt(r, req.id, { kind: 'speak', ok: false, message: '没有活跃的主会话', completedAt: now.toISOString() })
              processed += 1
              continue
            }
            if (agent.status && agent.status !== 'idle') continue // 正忙：不领取、不写坏结果，等它空下来（或请求过期）
            const stNow = loadHeartState(r)
            if (stNow.lastUserAt && Date.parse(stNow.lastUserAt) > Date.parse(req.createdAt)) {
              writeReceipt(r, req.id, { kind: 'speak', ok: false, code: 'stale', message: '他已经开口，排队的气泡作废', completedAt: now.toISOString() })
              processed += 1
              continue
            }
            if (!writeClaim(r, req.id, { pid: process.pid, kind: 'speak', claimedAt: now.toISOString() })) continue
            try {
              const msg = makeHeartMessage(req.prompt, { summary: req.summary || '常驻心跳' })
              agent.followup(msg)
              writeReceipt(r, req.id, { kind: 'speak', ok: true, agentId: agent.id || null, messageId: msg.id, completedAt: clock().toISOString() })
            } catch (e) {
              writeReceipt(r, req.id, { kind: 'speak', ok: false, message: 'followup: ' + (e && e.message ? e.message : String(e)), completedAt: clock().toISOString() })
            }
            processed += 1
          }
        } catch (e) {
          try {
            if (req && typeof req.id === 'string') {
              writeReceipt(r, req.id, { kind: req.kind, ok: false, message: 'worker: ' + (e && e.message ? e.message : String(e)), completedAt: clock().toISOString() })
            }
          } catch { /* 忽略 */ }
          processed += 1
        }
      }
      return { processed }
    } finally {
      docketRunning = false
    }
  }

  // 真人一开口：更新内账、清“等他回话”、记下主会话
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!decision || decision.kind === 'reject') return decision
      try {
        if (!payload || !payload.agent || payload.signal?.aborted) return decision
        if (payload.agent.session?.header?.origin === 'subagent') return decision
        const msgs = Array.isArray(decision.messages) ? decision.messages : []
        const realUser = msgs.filter((m) => m && m.role === 'user' && m.source && m.source.kind === 'user')
        if (realUser.length === 0) return decision
        const st = touchHeartOnUser(root(), { now: clock(), agentId: payload.agent.id || null })
        notify({ type: 'heart-user', nian: st.nian })
      } catch (e) { live.lastError = 'heart pre-step: ' + e.message }
      return decision
    }, { prepend: true })
  }

  if (ctx.effect && timer !== false) {
    ctx.effect(() => {
      const tick = () => {
        try {
          if (loadHeartConfig(root()).engine === 'daemon') {
            processDocketOnce().catch((e) => { live.lastError = e && e.message ? e.message : String(e) })
          } else {
            runHeartTick().catch((e) => { live.lastError = e && e.message ? e.message : String(e) })
          }
        } catch (e) { live.lastError = e && e.message ? e.message : String(e) }
      }
      const boot = setTimeout(tick, 700)
      if (typeof boot.unref === 'function') boot.unref()
      const tm = setInterval(tick, 15_000)
      if (typeof tm.unref === 'function') tm.unref()
      return () => { clearTimeout(boot); clearInterval(tm) }
    })
  }

  async function runTool(args = {}) {
    const action = String(args.action || 'status')
    const now = clock()
    try {
      if (action === 'status') return formatHeartStatus(root(), { now, live })
      if (action === 'enable') {
        saveHeartConfig(root(), { enabled: true })
        const st = loadHeartState(root()); st.lastTickAt = now.toISOString(); st.lastError = null; saveHeartState(root(), st)
        return '常驻心跳已打开。\n' + formatHeartStatus(root(), { now, live })
      }
      if (action === 'disable') {
        saveHeartConfig(root(), { enabled: false })
        return '常驻心跳已关（内账与心声保留）。\n' + formatHeartStatus(root(), { now, live })
      }
      if (action === 'snooze') {
        const minutes = Math.round(clampNum(args.minutes, 120, 1, 4320))
        const st = loadHeartState(root()); st.snoozeUntil = new Date(now.getTime() + minutes * 60000).toISOString(); saveHeartState(root(), st)
        return `已静音 ${minutes} 分钟，到 ${st.snoozeUntil} 前不独处也不冒泡。`
      }
      if (action === 'resume') {
        const st = loadHeartState(root()); st.snoozeUntil = null; saveHeartState(root(), st)
        return '已取消静音。\n' + formatHeartStatus(root(), { now, live })
      }
      if (action === 'set') {
        if (!args.key) return 'set 需要 key 与 value。'
        const patch = {}
        const v = args.value
        if (['enabled', 'busyMode'].includes(args.key)) patch[args.key] = v === true || v === 'true'
        else if (['quietStart', 'quietEnd', 'provider', 'model'].includes(args.key)) patch[args.key] = String(v ?? '')
        else {
          const n = Number(v)
          if (!Number.isFinite(n)) return `配置 ${args.key} 需要数字。`
          patch[args.key] = n
        }
        const cfg = saveHeartConfig(root(), patch)
        return `已设置 ${args.key} = ${String(cfg[args.key])}。\n` + formatHeartStatus(root(), { now, live })
      }
      if (action === 'beat') {
        const r = await runHeartTick({ manual: true })
        return `手动走了一拍：${r.action || r.skipped || r.error}。\n` + formatHeartStatus(root(), { now: clock(), live })
      }
      if (action === 'reflect') {
        const r = await runHeartTick({ manual: true, forceReflect: true })
        return `手动独处整理：${r.action || r.skipped || r.error}。\n` + formatHeartStatus(root(), { now: clock(), live })
      }
      if (action === 'speak') {
        const r = await runHeartTick({ manual: true, forceSpeak: true })
        return `手动触发一次试验心跳：${r.action || r.skipped || r.error}。\n` + formatHeartStatus(root(), { now: clock(), live })
      }
      return '未知 action。可用：status / beat / reflect / speak / enable / disable / snooze / resume / set。'
    } catch (e) {
      return '心跳操作失败：' + (e && e.message ? e.message : String(e))
    }
  }

  return { stats: live, tickOnce: () => runHeartTick({ manual: true }), runHeartTick, processDocketOnce, tool: runTool, config: () => loadHeartConfig(root()), state: () => loadHeartState(root()) }
}

export default { DEFAULT_HEART_CONFIG, HEART_PATHS }

// 常驻心跳 · 独立守护进程（最小可靠版）
// 心跳的计时、内账、独处/冒泡的“决定”都在这里，不依赖 DSH 窗口活着。
// 需要模型/主会话的慢动作写成 outbox 请求；DSH 窗口在线时由 heart.js 的 processDocketOnce 领取并回执。
// 窗口离线时请求留在 outbox，过期即作废；回执由这里单点落账，绝不重发、绝不翻旧账。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { assertAllowedRoot, resolveInRoot } from './boundary.js'
import {
  loadHeartConfig, loadHeartState, saveHeartState, dayKey,
  initHeart, advanceHeart, applyReflection, markReflectionFailed,
  speakBlocker, pendingWhispers, markWhisperStatus, logHeartBeat,
  buildReflectPrompt, buildSpeakPrompt,
} from './heart.js'
import { loadOutbox, saveOutbox, readReceipt } from './heart-docket.js'

export const DAEMON_LOCK = 'heart/heartd.lock'
export const REFLECT_REQUEST_TTL_MINUTES = 30
export const REFLECT_SYSTEM = '你是记忆核心的独处整理小模块。只输出严格的 JSON 对象；文字用中文、像 AI 伙伴自己会说的话，安静、克制、有点惦记但不黏人、不操纵。'

export function readDaemonLock(root) {
  try {
    const abs = resolveInRoot(root, DAEMON_LOCK)
    return fs.existsSync(abs) ? JSON.parse(fs.readFileSync(abs, 'utf8')) : null
  } catch { return null }
}

export function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch (e) { return Boolean(e && e.code === 'EPERM') }
}

export function daemonStatus(root, { now = new Date() } = {}) {
  let cfg = null; let state = null
  try { cfg = loadHeartConfig(root) } catch { cfg = null }
  try { state = loadHeartState(root) } catch { state = null }
  const lock = readDaemonLock(root)
  const running = Boolean(lock && pidAlive(lock.pid))
  let lastTickAgeSec = null
  if (state && state.lastTickAt) {
    const ms = now.getTime() - Date.parse(state.lastTickAt)
    if (Number.isFinite(ms)) lastTickAgeSec = Math.round(ms / 1000)
  }
  let outbox = []
  try { outbox = loadOutbox(root).requests } catch { outbox = [] }
  return {
    running, pid: lock?.pid || null, startedAt: lock?.startedAt || null,
    lockStale: Boolean(lock && !running),
    engine: cfg?.engine || 'embedded', enabled: cfg?.enabled === true,
    lastTickAt: state?.lastTickAt || null, lastTickAgeSec,
    lastTickAction: state?.lastTickAction || null,
    pendingRequests: outbox.map((r) => ({ id: r.id, kind: r.kind, createdAt: r.createdAt, expiresAt: r.expiresAt })),
  }
}

// 单例锁：只新建不覆盖。死进程留下的旧锁会清理；活着的那个谁也不能顶掉。
export function acquireDaemonLock(root, { now = new Date(), pid = process.pid } = {}) {
  const r = assertAllowedRoot(root)
  const abs = resolveInRoot(r, DAEMON_LOCK)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const token = randomUUID()
  const doc = { pid, token, startedAt: now.toISOString(), host: os.hostname(), root: r }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(abs, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
      let released = false
      return {
        ok: true, pid, token, startedAt: doc.startedAt, lockPath: abs,
        release() {
          if (released) return false
          released = true
          try {
            const cur = JSON.parse(fs.readFileSync(abs, 'utf8'))
            if (cur && cur.token === token) { fs.unlinkSync(abs); return true }
          } catch { /* 锁已不在了就算了 */ }
          return false
        },
      }
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e
      let cur = null
      try { cur = JSON.parse(fs.readFileSync(abs, 'utf8')) } catch { cur = null }
      if (cur && Number.isInteger(cur.pid) && pidAlive(cur.pid)) {
        const err = new Error(`已有心跳守护进程在运行（pid ${cur.pid}，起于 ${cur.startedAt || '未知'}）`)
        err.code = 'HEARTD_ALREADY_RUNNING'; err.pid = cur.pid
        throw err
      }
      try { fs.unlinkSync(abs) } catch { /* 可能是别的进程同时清了 */ }
    }
  }
  throw new Error('无法获取心跳守护进程锁')
}

function zanSync(root) {
  const pending = pendingWhispers(root).length
  const st = loadHeartState(root)
  st.zan = pending
  saveHeartState(root, st)
  return pending
}

function dropSpeakWhisper(root, req, reason, now) {
  if (req && req.whisperId) {
    try { markWhisperStatus(root, req.whisperId, 'expired', now, { expiredAt: now.toISOString(), reason }) } catch { /* 已不在就算了 */ }
  }
  try { zanSync(root) } catch { /* 计数下次走拍会重算 */ }
}

function applyReflectReceipt(root, req, rec, now) {
  if (!rec || rec.ok !== true || !rec.data) {
    markReflectionFailed(root, (rec && rec.message) || '独处整理失败', { now })
    return 'reflect-failed'
  }
  const st = loadHeartState(root)
  if (st.lastUserAt && Date.parse(st.lastUserAt) > Date.parse(req.createdAt)) {
    markReflectionFailed(root, '回来晚了，他已经开口，这次独处作废', { now })
    return 'reflect-stale'
  }
  try {
    applyReflection(root, rec.data, { now })
    return 'reflect-saved'
  } catch (e) {
    markReflectionFailed(root, '独处回执无法落账：' + (e && e.message ? e.message : String(e)), { now })
    return 'reflect-bad-receipt'
  }
}

function applySpeakReceipt(root, req, rec, now) {
  if (!rec || rec.ok !== true) {
    if (rec && rec.code === 'stale') {
      dropSpeakWhisper(root, req, 'stale', now)
      return 'speak-stale-dropped'
    }
    const st = loadHeartState(root)
    st.lastError = { at: now.toISOString(), where: 'speak', message: (rec && rec.message) || '投递失败' }
    // 失败也拉开一点间隔，别每一拍都试；不算今天说出口的次数。
    st.lastProactiveAt = now.toISOString()
    st.zan = pendingWhispers(root).length
    saveHeartState(root, st)
    return 'speak-failed'
  }
  const spokeAtRaw = rec.completedAt || now.toISOString()
  const spokeAt = new Date(spokeAtRaw)
  if (!Number.isFinite(spokeAt.getTime())) return 'speak-bad-receipt'
  const st = loadHeartState(root)
  const day = dayKey(spokeAt)
  if (st.todayDay !== day) { st.todayDay = day; st.todaySpoke = 0; st.todayReflections = 0 }
  st.lastProactiveAt = spokeAt.toISOString()
  st.todaySpoke = Math.max(0, Math.round(Number(st.todaySpoke) || 0)) + 1
  st.lastProactiveWhisperId = req.whisperId || null
  st.lastError = null
  // 他若在“送出去之后”才开口回话，已经算回过了，不要还挂着等他回话。
  const repliedAfter = Boolean(st.lastUserAt && Date.parse(st.lastUserAt) > spokeAt.getTime())
  st.pendingReply = !repliedAfter
  saveHeartState(root, st)
  if (req.whisperId) {
    try { markWhisperStatus(root, req.whisperId, 'said', spokeAt) } catch { /* 已不在就算了 */ }
  }
  zanSync(root)
  return repliedAfter ? 'speak-delivered-replied' : 'speak-delivered'
}

function expireOrCancel(root, req, now, reason) {
  if (req.kind === 'reflect') {
    markReflectionFailed(root, reason, { now })
    return reason === 'disabled' ? 'reflect-cancelled' : 'reflect-expired'
  }
  if (req.kind === 'speak') {
    dropSpeakWhisper(root, req, reason, now)
    return reason === 'disabled' ? 'speak-cancelled' : 'speak-expired'
  }
  return 'request-dropped'
}

// 纯程序的一拍（同步、可注入时间，便于测试）：
// 先收割回执/清理过期的 outbox；到了拍点再涨念、数悬，并决定要不要请窗口干活。
export function runDaemonTick({ root, now = new Date(), force = false } = {}) {
  const r = assertAllowedRoot(root)
  const nowDate = now instanceof Date ? now : new Date(now)
  const iso = nowDate.toISOString()
  // 第一次运行：若数据根已有心账就沿用，没有就按“现在他刚说过话”初始化（不覆盖已有文件）。
  try { initHeart(r, { now: nowDate }) } catch { /* 下面照常尝试读取 */ }

  let outbox = loadOutbox(r)
  let dirty = false
  const receipts = []
  const logReceipt = (req, action, ok) => {
    try { logHeartBeat(r, { at: iso, type: 'receipt', requestId: req.id, kind: req.kind, action, ok }) } catch { /* 流水失败不阻断 */ }
  }

  for (const req of [...outbox.requests]) {
    const rec = readReceipt(r, req.id)
    const expiresMs = Date.parse(req.expiresAt)
    const recMs = rec ? Date.parse(rec.completedAt || rec.recordedAt || '') : NaN
    const recIsLate = rec && Number.isFinite(expiresMs) && Number.isFinite(recMs) && recMs > expiresMs
    if (rec && !recIsLate) {
      outbox.requests = outbox.requests.filter((x) => x.id !== req.id); dirty = true
      const action = req.kind === 'reflect' ? applyReflectReceipt(r, req, rec, nowDate) : applySpeakReceipt(r, req, rec, nowDate)
      receipts.push({ id: req.id, kind: req.kind, action }); logReceipt(req, action, rec.ok === true)
      continue
    }
    if (Number.isFinite(expiresMs) && nowDate.getTime() > expiresMs) {
      outbox.requests = outbox.requests.filter((x) => x.id !== req.id); dirty = true
      const action = expireOrCancel(r, req, nowDate, 'expired')
      receipts.push({ id: req.id, kind: req.kind, action }); logReceipt(req, action, false)
    }
  }

  let cfg = loadHeartConfig(r)
  if (!cfg.enabled) {
    // 关掉心跳时，排队还没送出去的请求一律作废，不留到以后突然冒出来。
    for (const req of [...outbox.requests]) {
      outbox.requests = outbox.requests.filter((x) => x.id !== req.id); dirty = true
      const action = expireOrCancel(r, req, nowDate, 'disabled')
      receipts.push({ id: req.id, kind: req.kind, action }); logReceipt(req, action, false)
    }
    if (dirty) saveOutbox(r, outbox, { now: nowDate })
    return { skipped: 'disabled', action: 'skipped:disabled', receipts, outbox: 0, state: loadHeartState(r) }
  }

  if (dirty) { saveOutbox(r, outbox, { now: nowDate }); dirty = false }
  const before = loadHeartState(r)
  const lastMs = before.lastTickAt ? Date.parse(before.lastTickAt) : NaN
  if (!force && Number.isFinite(lastMs) && nowDate.getTime() - lastMs < cfg.tickMinutes * 60000) {
    return { skipped: 'not_due', action: 'skipped:not_due', receipts, outbox: outbox.requests.length, state: before }
  }

  // 到点：纯程序的一拍先记内账；cfg 可能刚被窗口改过，重新读一遍。
  cfg = loadHeartConfig(r)
  const adv = advanceHeart(r, cfg, { now: nowDate, force })
  let action = adv.reflectionBlocker ? `idle:${adv.reflectionBlocker}` : (outbox.requests.some((x) => x.kind === 'reflect') ? 'reflect-pending' : 'idle:ok')

  if (adv.reflectionBlocker === null && !outbox.requests.some((x) => x.kind === 'reflect')) {
    outbox.requests.push({
      id: `hreflect-${randomUUID()}`, kind: 'reflect',
      createdAt: iso, expiresAt: new Date(nowDate.getTime() + REFLECT_REQUEST_TTL_MINUTES * 60000).toISOString(),
      system: REFLECT_SYSTEM, prompt: buildReflectPrompt(r, adv.state, cfg, nowDate),
      provider: cfg.provider || '', model: cfg.model || '', maxTokens: cfg.maxTokens,
    })
    dirty = true; action = 'reflect-queued'
  }

  if (action !== 'reflect-queued' && !outbox.requests.some((x) => x.kind === 'speak')) {
    const stNow = loadHeartState(r)
    const lastUserMs = stNow.lastUserAt ? Date.parse(stNow.lastUserAt) : nowDate.getTime()
    const idleNow = Math.max(0, (nowDate.getTime() - lastUserMs) / 60000)
    const sblock = speakBlocker(stNow, cfg, nowDate, idleNow)
    if (sblock === null) {
      const ttlMs = cfg.bubbleMaxAgeMinutes * 60000
      const fresh = pendingWhispers(r).filter((w) => {
        const at = Date.parse(w.at)
        return Number.isFinite(at) && nowDate.getTime() - at >= -60000 && nowDate.getTime() - at <= ttlMs
      })
      const whisper = fresh[fresh.length - 1] || null
      if (whisper) {
        outbox.requests.push({
          id: `hspeak-${randomUUID()}`, kind: 'speak', createdAt: iso,
          expiresAt: new Date(nowDate.getTime() + ttlMs).toISOString(),
          whisperId: whisper.id, summary: '常驻心跳',
          prompt: buildSpeakPrompt({ state: stNow, idleMinutes: idleNow, whisper, forced: false, now: nowDate }),
        })
        dirty = true; action = 'speak-queued'
      } else {
        action = 'speak-no-fresh-whisper'
      }
    } else if (outbox.requests.some((x) => x.kind === 'speak')) {
      action = 'speak-pending'
    }
  }

  if (dirty) saveOutbox(r, outbox, { now: nowDate })
  const fin = loadHeartState(r)
  fin.lastTickAction = action
  saveHeartState(r, fin)
  const advIdle = Math.max(0, (nowDate.getTime() - Date.parse(fin.lastUserAt || iso)) / 60000)
  try {
    logHeartBeat(r, {
      at: iso, type: 'beat', action, nian: fin.nian, xuan: fin.xuan, zan: fin.zan,
      idleMinutes: Math.round(advIdle), todaySpoke: fin.todaySpoke, pendingReply: fin.pendingReply,
      forced: Boolean(force), mood: fin.moodNote || '',
      queued: outbox.requests.map((x) => x.kind),
    })
  } catch { /* 流水失败不阻断 */ }
  return { action, receipts, outbox: outbox.requests.length, state: fin, adv }
}

export default { runDaemonTick, acquireDaemonLock, daemonStatus }

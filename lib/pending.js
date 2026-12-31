// 挂念账 · 目的层（Step 5）：有始有终
// 5.1 挂念记录 addPending / listPending —— open/closed 追加快照，含来源事件号与线索，不删旧快照
// 5.2 醒来收工先翻 —— 召回（lib/retrieve.js 的 recall）会一并带回 open 挂念
// 5.3 结果回写 closePending —— 写 closed + 结果摘要；默认再沉淀一张候选卡（等巩固转正）

import {
  PATHS, PENDING_STATUS, PENDING_INTENT_STATES, PENDING_REPEAT, validatePending, validateCandidate,
} from './contract.js'
import { appendJsonl, readJsonl, foldById } from './boundary.js'
import { toLocalIso, normalizeClues, listAllCandidates } from './capture.js'

function pad(n) { return String(n).padStart(2, '0') }

// PM-1 薄版（v0.32）：挂念生命周期的最小计时/证据/状态。只追加快照，旧记录没有这些字段也能读。
export const PENDING_STATE_LABEL = Object.freeze({
  waiting: '等待中',
  needs_info: '需补信息',
  ready: '可提',
  done: '已了结',
  void: '已作废',
})
export const PENDING_REPEAT_LABEL = Object.freeze({ once: '一次性', daily: '每天', weekly: '每周' })
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS
const OPEN_INTENTS = ['waiting', 'needs_info', 'ready']

function parseMs(value) {
  if (value === undefined || value === null || value === '') return null
  const ms = Date.parse(String(value))
  if (!Number.isFinite(ms)) throw new Error(`时间格式不合法：${value}`)
  return ms
}

function timeField(value, key) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  const s = String(value).trim()
  parseMs(s)
  return s
}

function optionalText(value, field) {
  if (value === undefined || value === null) return ''
  const s = String(value).trim()
  if (s.length > 2000) throw new Error(`${field} 太长了（最多 2000 字）`)
  return s
}

function checkPlan(rec) {
  if (rec.repeat && rec.repeat !== 'once' && !rec.remindAt) throw new Error('repeat=daily/weekly 时需要同时给 remindAt（首次时点）')
  if (rec.remindAt && rec.expireAt && parseMs(rec.expireAt) <= parseMs(rec.remindAt)) throw new Error('expireAt 必须晚于 remindAt')
}

function applyPlan(rec, input) {
  if (input.intentState !== undefined) {
    if (input.intentState === null || input.intentState === '') delete rec.intentState
    else {
      if (!OPEN_INTENTS.includes(input.intentState)) throw new Error(`intentState 未了结时只能是 ${OPEN_INTENTS.join('/')} 之一（了结用 memory_pending_close，作废用 memory_pending_void）`)
      rec.intentState = input.intentState
    }
  }
  if (input.remindAt !== undefined) {
    const t = timeField(input.remindAt, 'remindAt')
    if (t) rec.remindAt = t; else delete rec.remindAt
  }
  if (input.expireAt !== undefined) {
    const t = timeField(input.expireAt, 'expireAt')
    if (t) rec.expireAt = t; else delete rec.expireAt
  }
  if (input.repeat !== undefined) {
    if (input.repeat === null || input.repeat === '') delete rec.repeat
    else {
      if (!PENDING_REPEAT.includes(input.repeat)) throw new Error(`repeat 必须是 ${PENDING_REPEAT.join('/')} 之一`)
      if (input.repeat === 'once') delete rec.repeat
      else rec.repeat = input.repeat
    }
  }
  if (input.evidence !== undefined) {
    const s = optionalText(input.evidence, 'evidence')
    if (s) rec.evidence = s; else delete rec.evidence
  }
  if (input.rearm === true) delete rec.remindedAt
  checkPlan(rec)
}

// 派生状态（不落盘）：closed 分为 done/void；open 里设了 expireAt 且已过期 => void。
// 没写 intentState 也没给时点的旧挂念默认「等待中」——没激活条件 ≠ 随时可以提。
export function pendingState(rec, now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now)
  if (rec.status === 'closed') return rec.intentState === 'void' ? 'void' : 'done'
  const cur = Number.isFinite(nowMs) ? nowMs : Date.now()
  const expireMs = parseMs(rec.expireAt)
  if (expireMs !== null && cur >= expireMs) return 'void'
  if (rec.intentState === 'void') return 'void'
  if (rec.intentState === 'waiting') return 'waiting'
  if (rec.intentState === 'needs_info') return 'needs_info'
  const remindMs = parseMs(rec.remindAt)
  if (rec.intentState === 'ready') return remindMs !== null && cur < remindMs ? 'waiting' : 'ready'
  if (remindMs !== null) return cur < remindMs ? 'waiting' : 'ready'
  return 'waiting'
}

// 这次“可提”是否还没提过。once：提过后不再重复；若之后显式改到新的 remindAt（晚于上次提醒）会重新到期。
// daily/weekly：每轮提醒后用 markPendingReminded 把 remindAt 推进到下一次。
export function pendingReminderDue(rec, now = new Date()) {
  if (pendingState(rec, now) !== 'ready') return false
  const repeat = rec.repeat || 'once'
  if (repeat !== 'once') return true
  const remindedMs = parseMs(rec.remindedAt)
  if (remindedMs === null) return true
  const remindMs = parseMs(rec.remindAt)
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now)
  return remindMs !== null && remindMs > remindedMs && Number.isFinite(nowMs) && nowMs >= remindMs
}

export function pendingView(rec, now = new Date()) {
  const state = pendingState(rec, now)
  return {
    ...rec,
    intentState: state,
    stateLabel: PENDING_STATE_LABEL[state],
    reminderDue: pendingReminderDue(rec, now),
    reminded: !!rec.remindedAt,
    repeat: rec.repeat || 'once',
  }
}

function stampOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function newId(prefix, taken = new Set(), now = new Date()) {
  const stamp = stampOf(now)
  for (let i = 0; i < 50; i++) {
    const id = `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    if (!taken.has(id)) return id
  }
  return `${prefix}-${stamp}-${Date.now().toString(36)}`
}

function allPending(root) {
  return [...foldById(readJsonl(root, PATHS.pending)).values()]
}

/* ------------------------------------------------ 5.1 挂念记录 ---- */

export function addPending(root, input = {}, { now = new Date() } = {}) {
  const title = String(input.title ?? '').replace(/\s+/g, ' ').trim()
  if (!title) throw new Error('title 必填（挂念的事，一句话）')
  const sourceEventId = String(input.sourceEventId ?? '').trim()
  if (!sourceEventId) throw new Error('sourceEventId 必填（从哪件事/哪句话起念）')
  const at = input.at ? String(input.at) : toLocalIso(now)
  const taken = new Set(allPending(root).map((p) => p.id))
  const rec = {
    id: input.id ? String(input.id) : newId('pend', taken, now),
    title,
    status: 'open',
    sourceEventId,
    clues: normalizeClues(input.clues ?? []),
    openedAt: at,
    updatedAt: at,
  }
  const body = input.body === undefined || input.body === null ? '' : String(input.body).trim()
  if (body) rec.body = body
  applyPlan(rec, input)
  const v = validatePending(rec)
  if (!v.ok) throw new Error('挂念记录字段不合法：' + v.errors.join('；'))
  appendJsonl(root, PATHS.pending, rec)
  return { id: rec.id, record: rec, file: PATHS.pending, state: pendingState(rec, now) }
}

export function listAllPending(root) {
  return allPending(root).sort((a, b) => String(b.openedAt || '').localeCompare(String(a.openedAt || '')))
}

export function listPending(root, { status = 'open', limit = 20, state, now = new Date() } = {}) {
  if (status !== undefined && status !== null && status !== 'all' && !PENDING_STATUS.includes(status)) {
    throw new Error(`status 必须是 ${PENDING_STATUS.join('/')} 或 all`)
  }
  if (state !== undefined && state !== null && !PENDING_INTENT_STATES.includes(state)) {
    throw new Error(`state 必须是 ${PENDING_INTENT_STATES.join('/')} 之一`)
  }
  let rows = listAllPending(root)
  if (status && status !== 'all') rows = rows.filter((r) => r.status === status)
  // open 列表里自动隐藏已过 expireAt 的（派生为作废，文件仍原样保留，用 status=all 能看见）。
  if (status === 'open') rows = rows.filter((r) => pendingState(r, now) !== 'void')
  if (state) rows = rows.filter((r) => pendingState(r, now) === state)
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
  return rows.slice(0, n)
}

export function findPending(root, id) {
  const key = String(id || '').trim()
  if (!key) throw new Error('id 必填')
  return allPending(root).find((p) => p.id === key) || null
}

/* ------------------------------------------------ PM-1 薄版：更新计划 / 记录已提 / 作废 ---- */

// 只更新 open 挂念的可选计划与状态：remindAt / expireAt / intentState / repeat / evidence / rearm。
// 不改标题与线索；每次追加快照，旧快照保留。
export function updatePending(root, input = {}, { now = new Date() } = {}) {
  const id = String(input.id ?? '').trim()
  if (!id) throw new Error('id 必填')
  const cur = findPending(root, id)
  if (!cur) throw new Error(`找不到挂念记录：${id}`)
  if (cur.status !== 'open') throw new Error(`挂念 ${id} 已了结或已作废，不能再改时机/状态`)
  const keys = ['intentState', 'remindAt', 'expireAt', 'repeat', 'evidence', 'rearm']
  if (!keys.some((k) => input[k] !== undefined)) throw new Error('没有要更新的字段：可给 intentState / remindAt / expireAt / repeat / evidence / rearm')
  const next = { ...cur }
  applyPlan(next, input)
  next.updatedAt = toLocalIso(now)
  const v = validatePending(next)
  if (!v.ok) throw new Error('挂念计划字段不合法：' + v.errors.join('；'))
  appendJsonl(root, PATHS.pending, next)
  return { id: next.id, record: next, file: PATHS.pending, state: pendingState(next, now) }
}

// 记录“这次真的提了”：只写提醒发出，不等于了结；once 提过后不再重复到期，
// daily/weekly 把 remindAt 推进到下一次。当前不是可提（等待/需补信息/已过期）会拒绝。
export function markPendingReminded(root, input = {}, { now = new Date() } = {}) {
  const id = String(input.id ?? '').trim()
  if (!id) throw new Error('id 必填')
  const cur = findPending(root, id)
  if (!cur) throw new Error(`找不到挂念记录：${id}`)
  if (cur.status !== 'open') throw new Error(`挂念 ${id} 已了结或已作废，不能再记已提`)
  const state = pendingState(cur, now)
  if (state === 'waiting') throw new Error(`还不能提：挂念 ${id} 当前是等待中（时点未到或未设可提条件）`)
  if (state === 'needs_info') throw new Error(`还不能提：挂念 ${id} 还在需补信息`)
  if (state === 'void') throw new Error(`不能再提：挂念 ${id} 已过有效期，请作废或重新安排`)
  if (!pendingReminderDue(cur, now)) throw new Error(`这次已经提过了（${cur.remindedAt}），不重复刷；等回应，或用 updatePending 设新时点/rearm 重新到期`)
  const at = toLocalIso(now)
  const repeat = cur.repeat || 'once'
  const next = { ...cur, remindedAt: at, remindCount: (Number.isInteger(cur.remindCount) ? cur.remindCount : 0) + 1 }
  if (repeat !== 'once') {
    const step = repeat === 'daily' ? DAY_MS : WEEK_MS
    const nowMs = (now instanceof Date ? now : new Date(now)).getTime()
    let nextMs = parseMs(cur.remindAt)
    if (nextMs === null) nextMs = nowMs
    do { nextMs += step } while (nextMs <= nowMs)
    next.remindAt = toLocalIso(new Date(nextMs))
  }
  next.updatedAt = at
  const v = validatePending(next)
  if (!v.ok) throw new Error('挂念提醒字段不合法：' + v.errors.join('；'))
  appendJsonl(root, PATHS.pending, next)
  return { id: next.id, record: next, file: PATHS.pending, state: pendingState(next, now), nextDueAt: next.remindAt || null }
}

// 作废（不沉淀候选、不算了结）：开着的挂念明确不跟了，或已过期清理时用。
export function voidPending(root, input = {}, { now = new Date() } = {}) {
  const id = String(input.id ?? '').trim()
  if (!id) throw new Error('id 必填')
  const cur = findPending(root, id)
  if (!cur) throw new Error(`找不到挂念记录：${id}`)
  if (cur.status !== 'open') throw new Error(`挂念 ${id} 已了结或已作废`)
  const reason = String(input.reason ?? '').trim()
  if (!reason) throw new Error('reason 必填（为什么不再跟了）')
  const at = toLocalIso(now)
  const closed = {
    ...cur,
    status: 'closed',
    intentState: 'void',
    result: `作废：${reason}`,
    voidReason: reason,
    closedAt: at,
    updatedAt: at,
  }
  const v = validatePending(closed)
  if (!v.ok) throw new Error('挂念作废字段不合法：' + v.errors.join('；'))
  appendJsonl(root, PATHS.pending, closed)
  return { id: closed.id, record: closed, file: PATHS.pending }
}

/* ------------------------------------------------ 5.3 结果回写 ---- */

export function closePending(root, input = {}, { now = new Date() } = {}) {
  const id = String(input.id ?? '').trim()
  if (!id) throw new Error('id 必填')
  const cur = findPending(root, id)
  if (!cur) throw new Error(`找不到挂念记录：${id}`)
  if (cur.status !== 'open') throw new Error(`挂念 ${id} 当前状态是 ${cur.status}，只有 open 才能回写结果`)
  const result = String(input.result ?? '').trim()
  if (!result) throw new Error('result 必填（行动后的结果摘要）')
  const at = toLocalIso(now)
  // 默认沉淀一张候选卡（等收工/早安巩固再决定要不要转正），可用 remember:false 关掉。
  // 两笔追加不是事务：先写候选、后关挂念。若候选已写成而挂念仍 open，重试时按 pendingId
  // 找回那张候选并复用，不重复生成；找不到半成品时，挂念保持 open，可直接重试。
  const remember = input.remember !== false
  const existing = listAllCandidates(root).find((c) => c && c.source === 'pending' && c.pendingId === cur.id) || null
  let cand = existing
  let createdCandidate = false
  if (remember && !existing) {
    cand = {
      id: newId('cand', new Set(), now),
      eventId: cur.sourceEventId,
      status: 'candidate',
      title: `挂念了结：${cur.title}`,
      body: `原挂念：${cur.body || cur.title}\n结果：${result}`,
      source: 'pending',
      pendingId: cur.id,
      scene: '挂念账回写',
      clues: normalizeClues(cur.clues ?? []),
      createdAt: at,
      updatedAt: at,
    }
    if (!cand.clues.length) delete cand.clues
    const cv = validateCandidate(cand)
    if (!cv.ok) throw new Error('了结候选卡字段不合法：' + cv.errors.join('；'))
    createdCandidate = true
  }

  const closed = {
    ...cur,
    status: 'closed',
    intentState: 'done',
    result,
    closedAt: at,
    updatedAt: at,
  }
  const resultEvidence = String(input.resultEvidence ?? '').trim()
  if (resultEvidence) closed.resultEvidence = resultEvidence
  const candidateId = cand ? cand.id : null
  if (candidateId) closed.candidateId = candidateId
  const v = validatePending(closed)
  if (!v.ok) throw new Error('挂念回写字段不合法：' + v.errors.join('；'))

  if (remember && createdCandidate) {
    // 候选在 addCandidate 同一格式的 candidates/YYYY-MM-DD.jsonl 里追加。
    appendJsonl(root, `${PATHS.candidatesDir}/${String(at).slice(0, 10)}.jsonl`, cand)
  }
  appendJsonl(root, PATHS.pending, closed)
  return { record: closed, candidateId, candidate: cand, recovered: !!existing }
}

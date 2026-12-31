// WM-1 近期状态层（v1，只作语境提示）：只追加的整份快照，旧快照可回退。
// 三到八行：近况 / 有效计划 / 要紧挂念；每条都带来源指针、'用户说的' 或 '我猜的·待确认'、有效期。
// 过期或尚未到生效时间的状态不展示、不冒充现在；不改长期卡、不改权重、不进召回打分。

import { appendJsonl, readJsonl } from './boundary.js'
import { toLocalIso } from './capture.js'
import { loadCards } from './retrieve.js'
import { findPending } from './pending.js'

export const WM1_LOG_PATH = 'state/wm1.jsonl'
export const WM1_VERSION = 1
export const WM1_SLOTS = Object.freeze(['recent', 'plans', 'pending'])
export const WM1_SLOT_LABELS = Object.freeze({
  recent: '近况',
  plans: '有效计划',
  pending: '要紧挂念',
})
export const WM1_SOURCE_TYPES = Object.freeze(['stated', 'inferred'])
export const WM1_SOURCE_LABELS = Object.freeze({
  stated: '用户说的',
  inferred: '我猜的·待确认',
})
export const WM1_MIN_ITEMS = 3
export const WM1_MAX_ITEMS = 8
export const WM1_MAX_TEXT = 80
export const WM1_MAX_HINT_CHARS = 1200

export class Wm1Error extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'Wm1Error'
    this.code = code
  }
}

function fail(code, message) { throw new Wm1Error(code, message) }

function toDate(now) {
  const d = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(d.getTime())) fail('WM1_INVALID', 'now 不是有效时间')
  return d
}

function pad(n) { return String(n).padStart(2, '0') }

function parseTime(value, label, { endOfDay = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) fail('WM1_INVALID', `${label} 必填，ISO 时间如 2026-12-31T23:00:00+08:00`)
  const s = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number)
    const dt = endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0)
    if (!Number.isFinite(dt.getTime())) fail('WM1_INVALID', `${label} 不是有效日期：${s}`)
    return dt
  }
  const t = new Date(s)
  if (!Number.isFinite(t.getTime())) fail('WM1_INVALID', `${label} 不是有效时间：${s}`)
  return t
}

function cleanText(v, idx) {
  if (typeof v !== 'string') fail('WM1_INVALID', `第 ${idx + 1} 条的 text 必须是字符串`)
  const text = v.replace(/\s+/g, ' ').trim()
  if (!text) fail('WM1_INVALID', `第 ${idx + 1} 条的 text 不能为空`)
  if (Array.from(text).length > WM1_MAX_TEXT) fail('WM1_INVALID', `第 ${idx + 1} 条的 text 太长（上限 ${WM1_MAX_TEXT} 字），写短一点`)
  return text
}

function cleanPointer(v, label, idx) {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string') fail('WM1_INVALID', `第 ${idx + 1} 条的 ${label} 必须是字符串`)
  const s = v.trim()
  if (!s) return null
  if (s.length > 160) fail('WM1_INVALID', `第 ${idx + 1} 条的 ${label} 太长`)
  return s
}

function normalizeItem(input, idx, { now, root, checks, checkPointers }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('WM1_INVALID', `第 ${idx + 1} 条必须是对象`)
  if (!WM1_SLOTS.includes(input.slot)) fail('WM1_INVALID', `第 ${idx + 1} 条 slot 只能是 ${WM1_SLOTS.join(' / ')}`)
  if (!WM1_SOURCE_TYPES.includes(input.sourceType)) fail('WM1_INVALID', `第 ${idx + 1} 条 sourceType 必须是 stated（用户说的）或 inferred（我猜的·待确认）`)
  const text = cleanText(input.text, idx)
  const sourceEventId = cleanPointer(input.sourceEventId, 'sourceEventId', idx)
  const cardId = cleanPointer(input.cardId, 'cardId', idx)
  const pendingId = cleanPointer(input.pendingId, 'pendingId', idx)
  if (!sourceEventId && !cardId && !pendingId) {
    fail('WM1_SOURCE_MISSING', `第 ${idx + 1} 条没有来源：sourceEventId / cardId / pendingId 至少填一个`)
  }
  const from = input.validFrom === undefined || input.validFrom === null || input.validFrom === ''
    ? now
    : parseTime(input.validFrom, `第 ${idx + 1} 条的 validFrom`)
  const until = parseTime(input.validUntil, `第 ${idx + 1} 条的 validUntil`, { endOfDay: true })
  if (until.getTime() <= from.getTime()) fail('WM1_INVALID', `第 ${idx + 1} 条的 validUntil 必须晚于 validFrom`)

  if (checkPointers) {
    if (cardId) {
      if (!checks.cards) checks.cards = new Set(loadCards(root).cards.map((c) => c.id))
      if (!checks.cards.has(cardId)) fail('WM1_CARD_NOT_FOUND', `第 ${idx + 1} 条的 cardId 不存在或不是 active 长期卡：${cardId}`)
    }
    if (pendingId && !findPending(root, pendingId)) {
      fail('WM1_PENDING_NOT_FOUND', `第 ${idx + 1} 条的 pendingId 在挂念账里找不到：${pendingId}`)
    }
  }
  return {
    slot: input.slot,
    text,
    sourceType: input.sourceType,
    sourceEventId,
    cardId,
    pendingId,
    validFrom: from.toISOString(),
    validUntil: until.toISOString(),
  }
}

function readSnapshots(root) {
  return readJsonl(root, WM1_LOG_PATH).filter((r) => r && r.kind === 'wm1' && typeof r.id === 'string' && Array.isArray(r.items))
}

function newSnapshotId(root, now) {
  const d = now
  const taken = new Set(readSnapshots(root).map((s) => s.id))
  for (let i = 0; i < 50; i++) {
    const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
    const id = `wm1-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${rand}`
    if (!taken.has(id)) return id
  }
  return `wm1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/* ------------------------------------------------ 写入 / 回退 ---- */

// 只追加一份完整快照（三到八行），旧快照原样留在 JSONL 历史里。
// checkPointers：cardId 必须能在当前 active 长期卡里找到；pendingId 必须能在挂念账里找到。
export function writeRecentState(root, { items, reason = '', author = '助手', now = new Date() } = {}) {
  const nowD = toDate(now)
  if (!Array.isArray(items)) fail('WM1_INVALID', 'items 必须是数组（每条含 slot/text/sourceType/来源/有效期）')
  if (items.length < WM1_MIN_ITEMS || items.length > WM1_MAX_ITEMS) {
    fail('WM1_ITEMS_RANGE', `近期状态要写 ${WM1_MIN_ITEMS}–${WM1_MAX_ITEMS} 行，当前写了 ${items.length} 行`)
  }
  const checks = {}
  const normalized = items.map((it, i) => normalizeItem(it, i, { now: nowD, root, checks, checkPointers: true }))
  const prev = readSnapshots(root).at(-1) || null
  const rec = {
    kind: 'wm1',
    version: WM1_VERSION,
    id: newSnapshotId(root, nowD),
    at: nowD.toISOString(),
    author: String(author || '助手').slice(0, 40),
    reason: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    replaces: prev ? prev.id : null,
    restoredFrom: null,
    items: normalized,
  }
  appendJsonl(root, WM1_LOG_PATH, rec)
  return { snapshot: rec, snapshotId: rec.id, activeCount: rec.items.filter((it) => isCurrentAt(it, nowD)).length }
}

// 回退 = 把旧快照的内容作为一份新快照追加（不删历史、不改旧行）。
export function rollbackRecentState(root, { snapshotId, reason = '', author = '助手', now = new Date() } = {}) {
  const nowD = toDate(now)
  if (typeof snapshotId !== 'string' || !snapshotId.trim()) fail('WM1_INVALID', 'snapshotId 必填')
  const snaps = readSnapshots(root)
  const target = snaps.find((s) => s.id === snapshotId.trim())
  if (!target) fail('WM1_SNAPSHOT_NOT_FOUND', `找不到快照：${snapshotId}`)
  if (!Array.isArray(target.items) || target.items.length < WM1_MIN_ITEMS || target.items.length > WM1_MAX_ITEMS) {
    fail('WM1_INVALID', '目标快照的行数不合法，不能回退')
  }
  const normalized = target.items.map((it, i) => normalizeItem({ ...it }, i, { now: nowD, root, checks: {}, checkPointers: false }))
  const prev = snaps.at(-1) || null
  const rec = {
    kind: 'wm1',
    version: WM1_VERSION,
    id: newSnapshotId(root, nowD),
    at: nowD.toISOString(),
    author: String(author || '助手').slice(0, 40),
    reason: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || `回退到 ${target.id}`,
    replaces: prev ? prev.id : null,
    restoredFrom: target.id,
    items: normalized,
  }
  appendJsonl(root, WM1_LOG_PATH, rec)
  return { snapshot: rec, snapshotId: rec.id, restoredFrom: target.id }
}

/* ------------------------------------------------ 读取 / 时点视图 ---- */

export function isCurrentAt(item, now = new Date()) {
  const t = now instanceof Date ? now.getTime() : new Date(now).getTime()
  const from = Date.parse(item.validFrom)
  const until = Date.parse(item.validUntil)
  return Number.isFinite(t) && Number.isFinite(from) && Number.isFinite(until) && t >= from && t <= until
}

export function itemStatusAt(item, now = new Date()) {
  const t = now instanceof Date ? now.getTime() : new Date(now).getTime()
  const from = Date.parse(item.validFrom)
  const until = Date.parse(item.validUntil)
  if (!Number.isFinite(t) || !Number.isFinite(from) || !Number.isFinite(until)) return 'expired'
  if (t < from) return 'future'
  if (t > until) return 'expired'
  return 'current'
}

export function latestRecentStateSnapshot(root) {
  return readSnapshots(root).at(-1) || null
}

export function recentStateAt(root, { now = new Date(), includeExpired = false } = {}) {
  const nowD = toDate(now)
  const snap = latestRecentStateSnapshot(root)
  if (!snap) {
    return { hasState: false, snapshotId: null, at: null, author: null, reason: '', restoredFrom: null, items: [], currentCount: 0, expiredCount: 0, futureCount: 0 }
  }
  const annotated = snap.items.map((it) => ({ ...it, status: itemStatusAt(it, nowD) }))
  const current = annotated.filter((it) => it.status === 'current')
  const expiredCount = annotated.filter((it) => it.status === 'expired').length
  const futureCount = annotated.filter((it) => it.status === 'future').length
  return {
    hasState: true,
    snapshotId: snap.id,
    at: snap.at,
    author: snap.author || '助手',
    reason: snap.reason || '',
    restoredFrom: snap.restoredFrom || null,
    items: includeExpired ? annotated : current,
    currentCount: current.length,
    expiredCount,
    futureCount,
  }
}

export function listRecentStateSnapshots(root, { limit = 10 } = {}) {
  const snaps = readSnapshots(root).slice().reverse()
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10
  return snaps.slice(0, n)
}

/* ------------------------------------------------ 展示 / 注入 ---- */

function shortTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return String(iso || '')
  return toLocalIso(d).slice(0, 16).replace('T', ' ')
}

export function sourcePointerText(it) {
  const parts = []
  if (it.cardId) parts.push(`卡 ${it.cardId}`)
  if (it.sourceEventId) parts.push(`事件 ${it.sourceEventId}`)
  if (it.pendingId) parts.push(`挂念 ${it.pendingId}`)
  return parts.join('；')
}

export function formatRecentStateReport(root, { now = new Date(), includeExpired = false } = {}) {
  const nowD = toDate(now)
  const r = recentStateAt(root, { now: nowD, includeExpired })
  const lines = ['【WM-1 近期状态】只作语境提示，不是事实依据；需要证据时按来源指针查原文。']
  if (!r.hasState) {
    lines.push('还没有写过近期状态（state/wm1.jsonl 不存在或为空）。')
    return lines.join('\n')
  }
  lines.push(`当前快照：${r.snapshotId}｜更新于 ${shortTime(r.at)}｜${r.author}${r.reason ? '｜' + r.reason : ''}${r.restoredFrom ? `｜回退自 ${r.restoredFrom}` : ''}`)
  if (r.items.length === 0) {
    lines.push('现在没有有效条目（要么都过期了，要么还没到生效时间）；过期状态不会冒充现在。')
  } else {
    r.items.forEach((it, i) => {
      const status = it.status === 'current' ? '' : `（${it.status === 'expired' ? '已过期' : '未生效'}）`
      lines.push(`${i + 1}. [${WM1_SLOT_LABELS[it.slot]}｜${WM1_SOURCE_LABELS[it.sourceType]}]${status} ${it.text}`)
      lines.push(`   有效：${shortTime(it.validFrom)} → ${shortTime(it.validUntil)}｜来源：${sourcePointerText(it)}`)
    })
  }
  if (!includeExpired && (r.expiredCount || r.futureCount)) {
    lines.push(`另有 ${r.expiredCount} 条已过期、${r.futureCount} 条尚未生效，未展示（要看用 includeExpired=true）。`)
  }
  return lines.join('\n')
}

export function formatRecentStateHistory(root, { limit = 10 } = {}) {
  const snaps = listRecentStateSnapshots(root, { limit })
  if (!snaps.length) return '近期状态还没有历史快照。'
  return ['【WM-1 近期状态快照历史（只增不删）】', ...snaps.map((s) =>
    `- ${s.id}｜${shortTime(s.at)}｜${s.items.length} 行｜${s.author || '助手'}${s.restoredFrom ? `｜回退自 ${s.restoredFrom}` : ''}${s.reason ? '｜' + s.reason : ''}`
  )].join('\n')
}

// 给自动注入用：只给当前有效的条目，带标签、有效期与来源；过期/未生效不出现。
// 字数预算 WM1_MAX_HINT_CHARS；预算不够就少投几条，不截断来源指针。
export function buildRecentStateHint(root, { now = new Date(), maxLines = WM1_MAX_ITEMS } = {}) {
  const nowD = toDate(now)
  const r = recentStateAt(root, { now: nowD })
  if (!r.items.length) return null
  const cap = Math.min(WM1_MAX_ITEMS, Math.max(1, Number.isInteger(maxLines) ? maxLines : WM1_MAX_ITEMS))
  const lines = ['【记忆核心 · 近期状态（只是语境提示，不是事实依据；要证据就按来源查原文；用户当前说的话优先）】']
  for (const it of r.items.slice(0, cap)) {
    lines.push(`- [${WM1_SLOT_LABELS[it.slot]}｜${WM1_SOURCE_LABELS[it.sourceType]}] ${it.text}｜有效至 ${shortTime(it.validUntil)}｜来源：${sourcePointerText(it)}`)
  }
  while (lines.length > 2 && lines.join('\n').length > WM1_MAX_HINT_CHARS) lines.pop()
  if (lines.length === 1) return null
  return lines.join('\n')
}

/* ------------------------------------------------ 话题切换判定 ---- */

function topicTokens(s) {
  const text = String(s ?? '').toLowerCase()
  const tokens = new Set()
  for (const m of text.matchAll(/[a-z0-9]{2,}/g)) tokens.add(m[0])
  for (const m of text.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0]
    if (run.length === 1) continue
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
  }
  return tokens
}

// 粗略的“话题切换”启发：上一句与这一句的主题字几乎没有重叠，且这一句不是指代/承接句（FOLLOWUP_RE 由 routine 判）。
export function isRecentStateTopicSwitch(prevText, text) {
  const prev = topicTokens(prevText)
  const cur = topicTokens(text)
  if (!prev.size) return true
  if (!cur.size) return false
  let shared = 0
  for (const t of cur) if (prev.has(t)) shared++
  return shared / Math.min(prev.size, cur.size) < 0.2
}

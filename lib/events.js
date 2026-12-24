// 自动事件持久记录：把本次运行里发生过的自动召回、整理、间隔唤醒、手动初筛与心跳动作
// 追加到数据根内的 logs/events.jsonl，重启后还能查到。只存动作摘要，不存召回正文或心声原文。

import { randomUUID } from 'node:crypto'
import { appendJsonl, readJsonl } from './boundary.js'

export const EVENTS_LOG = 'logs/events.jsonl'
export const MAX_VISIBLE_EVENTS = 50

const ACTION_TYPES = new Set(['morning-catchup', 'evening-screen', 'evening-screen-skipped', 'daily-maintenance', 'manual-screen'])

function shortText(value, max = 300) {
  if (typeof value !== 'string') return undefined
  return value.length > max ? value.slice(0, max) + '…' : value
}

function cleanAction(a) {
  if (!a || typeof a !== 'object') return null
  const type = shortText(a.type, 80)
  if (!type) return null
  const out = { type }
  for (const k of ['forDay', 'reason']) {
    const v = shortText(a[k], 160)
    if (v !== undefined) out[k] = v
  }
  for (const k of ['nominations', 'carriedOver', 'demoted']) {
    if (typeof a[k] === 'number' && Number.isFinite(a[k])) out[k] = a[k]
  }
  if (typeof a.ledger === 'boolean') out.ledger = a.ledger
  if (typeof a.journalFound === 'boolean') out.journalFound = a.journalFound
  if (typeof a.skipped === 'boolean') out.skipped = a.skipped
  return out
}

// 只留白名单里的摘要字段；text/whispers 这类正文不落事件日志。
export function sanitizeAutoEvent(ev = {}, now = new Date()) {
  const at = typeof ev.at === 'string' && Number.isFinite(Date.parse(ev.at)) ? ev.at : now.toISOString()
  const type = shortText(ev.type || ev.kind || ev.action, 80) || 'event'
  const out = {
    id: typeof ev.id === 'string' && ev.id ? ev.id.slice(0, 80) : randomUUID(),
    at,
    type,
  }
  for (const k of ['mode', 'agentId', 'where', 'forDay', 'message', 'reason']) {
    const v = shortText(ev[k], k === 'message' ? 240 : 120)
    if (v !== undefined) out[k] = v
  }
  for (const k of ['count', 'gapHours', 'elapsedMs', 'woke', 'added', 'n', 'hits', 'nominations', 'carriedOver', 'files', 'bytes']) {
    if (typeof ev[k] === 'number' && Number.isFinite(ev[k])) out[k] = ev[k]
  }
  for (const k of ['ok', 'legacy', 'journalFound']) {
    if (typeof ev[k] === 'boolean') out[k] = ev[k]
  }
  if (Array.isArray(ev.actions)) {
    out.actions = ev.actions.slice(0, 20).map(cleanAction).filter(Boolean)
  }
  return out
}

export function appendAutoEvent(root, ev, { now = new Date() } = {}) {
  const clean = sanitizeAutoEvent(ev, now)
  appendJsonl(root, EVENTS_LOG, clean)
  return clean
}

// 按时间先后返回最近 limit 条（旧 → 新）。文件损坏/缺失时尽量读出还能辨认的记录，不抛错。
export function readRecentAutoEvents(root, { limit = MAX_VISIBLE_EVENTS } = {}) {
  let rows = []
  try { rows = readJsonl(root, EVENTS_LOG) } catch { rows = [] }
  const clean = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.type !== 'string' || typeof row.at !== 'string') continue
    clean.push(sanitizeAutoEvent(row, new Date(row.at)))
  }
  const n = Math.max(1, Math.min(500, Number(limit) || MAX_VISIBLE_EVENTS))
  return clean.slice(-n)
}

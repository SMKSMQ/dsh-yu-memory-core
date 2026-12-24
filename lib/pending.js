// 挂念账 · 目的层（Step 5）：有始有终
// 5.1 挂念记录 addPending / listPending —— open/closed 追加快照，含来源事件号与线索，不删旧快照
// 5.2 醒来收工先翻 —— 召回（lib/retrieve.js 的 recall）会一并带回 open 挂念
// 5.3 结果回写 closePending —— 写 closed + 结果摘要；默认再沉淀一张候选卡（等巩固转正）

import {
  PATHS, PENDING_STATUS, validatePending, validateCandidate,
} from './contract.js'
import { appendJsonl, readJsonl, foldById } from './boundary.js'
import { toLocalIso, normalizeClues, listAllCandidates } from './capture.js'

function pad(n) { return String(n).padStart(2, '0') }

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
  const v = validatePending(rec)
  if (!v.ok) throw new Error('挂念记录字段不合法：' + v.errors.join('；'))
  appendJsonl(root, PATHS.pending, rec)
  return { id: rec.id, record: rec, file: PATHS.pending }
}

export function listAllPending(root) {
  return allPending(root).sort((a, b) => String(b.openedAt || '').localeCompare(String(a.openedAt || '')))
}

export function listPending(root, { status = 'open', limit = 20 } = {}) {
  if (status !== undefined && status !== null && status !== 'all' && !PENDING_STATUS.includes(status)) {
    throw new Error(`status 必须是 ${PENDING_STATUS.join('/')} 或 all`)
  }
  let rows = listAllPending(root)
  if (status && status !== 'all') rows = rows.filter((r) => r.status === status)
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
  return rows.slice(0, n)
}

export function findPending(root, id) {
  const key = String(id || '').trim()
  if (!key) throw new Error('id 必填')
  return allPending(root).find((p) => p.id === key) || null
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
    result,
    closedAt: at,
    updatedAt: at,
  }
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

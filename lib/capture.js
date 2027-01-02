// 采集层（Step 2）：候选卡、小账本 journal、收料 collect 的写入与查询。
// 只负责「记进来」——转正/降权/召回等逻辑留给后续步骤。

import fs from 'node:fs'
import {
  PATHS, CANDIDATE_STATUS, COLLECT_STATUS,
  validateCandidate, validateJournalEntry, validateCollect,
  candidateFilePath, collectFilePath, journalFilePath, dayStamp,
} from './contract.js'
import {
  appendJsonl, appendText, readText, readJsonl, foldById, resolveInRoot,
} from './boundary.js'

function pad(n) {
  return String(n).padStart(2, '0')
}

// 本地时间 ISO（带时区偏移），如 2026-12-15T20:30:00+08:00
export function toLocalIso(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const oh = pad(Math.floor(Math.abs(off) / 60))
  const om = pad(Math.abs(off) % 60)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${oh}:${om}`
}

function dayFromIso(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(iso || ''))
  if (m) return m[1]
  return dayStamp(new Date(iso))
}

function oneLine(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim()
}

function dateForDay(day) {
  return new Date(`${day}T00:00:00`)
}

function fileFor(kind, iso) {
  const d = dateForDay(dayFromIso(iso))
  if (kind === 'candidates') return candidateFilePath(d)
  if (kind === 'collect') return collectFilePath(d)
  if (kind === 'journal') return journalFilePath(d)
  throw new Error('未知的记录类型')
}

// 线索归一化：接受数组或逗号/顿号/空白分隔的字符串，最多 4 个
export function normalizeClues(input) {
  let arr = []
  if (Array.isArray(input)) arr = input
  else if (typeof input === 'string') arr = input.split(/[,，、;；\s]+/)
  else if (input === undefined || input === null) arr = []
  else throw new Error('clues 必须是字符串数组或逗号分隔的字符串')
  return arr.map((x) => oneLine(x)).filter(Boolean).slice(0, 4)
}

function newId(prefix, taken = new Set()) {
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  for (let i = 0; i < 50; i++) {
    const id = `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    if (!taken.has(id)) return id
  }
  return `${prefix}-${stamp}-${Date.now().toString(36)}`
}

function assertValid(result, label) {
  if (!result.ok) throw new Error(`${label}字段不合法：${result.errors.join('；')}`)
}

// 列出某子目录下的 .jsonl 文件名（按名排序）；不存在返回 []
export function listJsonlFiles(root, subdir) {
  const dirAbs = resolveInRoot(root, subdir)
  if (!fs.existsSync(dirAbs)) return []
  return fs.readdirSync(dirAbs).filter((f) => f.endsWith('.jsonl')).sort()
}

// 读并列流文件所有行（不折叠）
function allRows(root, subdir, files) {
  const names = files ?? listJsonlFiles(root, subdir)
  const rows = []
  for (const f of names) rows.push(...readJsonl(root, `${subdir}/${f}`))
  return rows
}

/* ------------------------------------------------------ 候选卡 ---- */

export function addCandidate(root, input = {}) {
  const createdAt = input.createdAt ? String(input.createdAt) : toLocalIso()
  const rel = fileFor('candidates', createdAt)
  const rowsToday = readJsonl(root, rel)
  const taken = new Set(foldById(rowsToday).keys())
  const status = input.status === undefined ? 'candidate' : input.status
  if (!CANDIDATE_STATUS.includes(status)) throw new Error(`候选卡 status 必须是 ${CANDIDATE_STATUS.join('/')} 之一`)
  const rec = {
    id: input.id ? String(input.id) : newId('cand', taken),
    eventId: oneLine(input.eventId),
    status,
    title: oneLine(input.title),
    body: String(input.body ?? '').trim(),
    source: oneLine(input.source) || 'chat',
    scene: oneLine(input.scene),
    topic: oneLine(input.topic),
    clues: normalizeClues(input.clues),
    tone: input.tone === undefined ? '' : String(input.tone),
    createdAt,
    updatedAt: input.updatedAt ? String(input.updatedAt) : createdAt,
  }
  if (input.weightHint !== undefined && input.weightHint !== null && input.weightHint !== '') {
    rec.weightHint = Number(input.weightHint)
  }
  for (const key of ['kindHint', 'section', 'tag', 'useWhen', 'notWhen', 'content', 'evidence', 'lessonStatus']) {
    if (input[key] !== undefined && input[key] !== null) {
      const v = ['section', 'tag', 'useWhen', 'notWhen', 'content', 'kindHint'].includes(key) ? oneLine(input[key]) : String(input[key]).trim()
      if (v) rec[key] = v
    }
  }
  if (input.promotedRef !== undefined && input.promotedRef !== null && input.promotedRef !== '') rec.promotedRef = String(input.promotedRef)
  if (input.demotedAt !== undefined && input.demotedAt !== null && input.demotedAt !== '') rec.demotedAt = String(input.demotedAt)
  if (input.emotionalPeak !== undefined) rec.emotionalPeak = input.emotionalPeak === true
  if (input.peakWhy !== undefined && input.peakWhy !== null) {
    const why = oneLine(input.peakWhy)
    if (why) rec.peakWhy = why
  }
  if (input.peakMarkedAt !== undefined && input.peakMarkedAt !== null && input.peakMarkedAt !== '') rec.peakMarkedAt = String(input.peakMarkedAt)
  for (const k of ['scene', 'topic']) if (!rec[k]) delete rec[k]
  assertValid(validateCandidate(rec), '候选卡')
  appendJsonl(root, rel, rec)
  return { id: rec.id, record: rec, file: rel }
}

export function listCandidates(root, { day, status, limit = 10 } = {}) {
  if (status !== undefined && status !== null && status !== '' && !CANDIDATE_STATUS.includes(status)) {
    throw new Error(`status 必须是 ${CANDIDATE_STATUS.join('/')} 之一`)
  }
  let files
  if (day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('day 格式应为 YYYY-MM-DD')
    files = [`${day}.jsonl`]
  } else {
    files = listJsonlFiles(root, PATHS.candidatesDir)
  }
  let rows = [...foldById(allRows(root, PATHS.candidatesDir, files)).values()]
  if (status) rows = rows.filter((r) => r.status === status)
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10
  return rows.slice(0, n)
}

export function listAllCandidates(root) {
  return [...foldById(allRows(root, PATHS.candidatesDir)).values()]
}

/* ------------------------------------------------------ 小账本 ---- */

export function addJournalEntry(root, input = {}) {
  const at = input.at ? String(input.at) : toLocalIso()
  let mode = ''
  if (input.mode !== undefined && input.mode !== null && String(input.mode).trim() !== '') {
    const m = String(input.mode).trim()
    if (m !== 'companion' && m !== 'work') throw new Error(`小账本模式只能是 companion 或 work，收到：${m}`)
    mode = m
  }
  const rec = {
    eventId: oneLine(input.eventId),
    source: oneLine(input.source) || 'chat',
    text: oneLine(input.text),
    at,
    ...(mode ? { mode } : {}),
  }
  assertValid(validateJournalEntry(rec), '小账本条')
  const day = dayFromIso(at)
  const rel = fileFor('journal', at)
  if (readText(root, rel) === null) appendText(root, rel, `# ${day} 小账本\n\n`)
  let hhmm = /T(\d{2}:\d{2})/.exec(at)?.[1]
  if (!hhmm) {
    const d = new Date(at)
    hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const line = `- ${hhmm} [source:${rec.source}] [eventId:${rec.eventId}]${rec.mode ? ` [mode:${rec.mode}]` : ''} ${rec.text}`
  appendText(root, rel, line + '\n')
  return { file: rel, line, record: rec }
}

export function readJournal(root, day = dayStamp(new Date())) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('day 格式应为 YYYY-MM-DD')
  return readText(root, `${PATHS.journalDir}/${day}.md`)
}

export function listJournalDays(root) {
  const dirAbs = resolveInRoot(root, PATHS.journalDir)
  if (!fs.existsSync(dirAbs)) return []
  return fs.readdirSync(dirAbs).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).map((f) => f.slice(0, 10)).sort()
}

/* ------------------------------------------------------ 收料 ---- */

export function addCollect(root, input = {}) {
  const addedAt = input.addedAt ? String(input.addedAt) : toLocalIso()
  const all = foldById(allRows(root, PATHS.collectDir))
  const status = input.status === undefined ? 'queued' : input.status
  if (!COLLECT_STATUS.includes(status)) throw new Error(`收料 status 必须是 ${COLLECT_STATUS.join('/')} 之一`)
  const rec = {
    id: input.id ? String(input.id) : newId('col', new Set(all.keys())),
    title: oneLine(input.title),
    source: String(input.source ?? '').trim(),
    summary: input.summary === undefined ? undefined : String(input.summary).trim(),
    kind: input.kind === undefined || input.kind === '' ? 'note' : oneLine(input.kind),
    status,
    clues: normalizeClues(input.clues),
    addedAt,
    updatedAt: input.updatedAt ? String(input.updatedAt) : addedAt,
  }
  if (rec.summary === '') delete rec.summary
  assertValid(validateCollect(rec), '收料')
  const rel = fileFor('collect', addedAt)
  appendJsonl(root, rel, rec)
  return { id: rec.id, record: rec, file: rel }
}

export function listCollects(root, { status = 'queued', limit = 10 } = {}) {
  if (status !== undefined && status !== null && status !== 'all' && !COLLECT_STATUS.includes(status)) {
    throw new Error(`status 必须是 ${COLLECT_STATUS.join('/')} 或 all`)
  }
  let rows = [...foldById(allRows(root, PATHS.collectDir)).values()]
  if (status && status !== 'all') rows = rows.filter((r) => r.status === status)
  rows.sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')))
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10
  return rows.slice(0, n)
}

/* ------------------------------------------------------ 汇总 ---- */

export function storeSummary(root) {
  const cands = listAllCandidates(root)
  const collects = [...foldById(allRows(root, PATHS.collectDir)).values()]
  const pending = [...foldById(readJsonl(root, PATHS.pending)).values()]
  return {
    candidates: cands.length,
    candidatesOpen: cands.filter((c) => c.status === 'candidate').length,
    collects: collects.length,
    collectsQueued: collects.filter((c) => c.status === 'queued').length,
    pendingOpen: pending.filter((p) => p.status === 'open').length,
    journalDays: listJournalDays(root).length,
  }
}

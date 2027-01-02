// 挂念账 / 小账本的分模式口吻版本账本（sidecar only）。
// 原文文件与追加账本永不改写；版本按 (targetId, mode) 追加，
// 状态机与卡片文风一致：draft -> applied | revoked；原文变化则 stale 并回退原文。
import crypto from 'node:crypto'
import { appendJsonl, readText } from './boundary.js'
import { findPending } from './pending.js'
import { readJournal } from './capture.js'

export const NOTE_STYLE_LEDGER_PATH = 'modes/note-style-versions.jsonl'
export const NOTE_STYLE_MODES = Object.freeze(['companion', 'work'])
export const NOTE_STYLE_STATUSES = Object.freeze(['draft', 'applied', 'revoked'])

function toIso(v) {
  if (v instanceof Date) return v.toISOString()
  if (v && typeof v.toISOString === 'function') return v.toISOString()
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString()
  return new Date().toISOString()
}
function clean(v, max = 4000) { return String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max) }
function sha(text) { return crypto.createHash('sha256').update(String(text ?? '')).digest('hex') }
function normMode(v) {
  const m = String(v ?? '').trim()
  if (!NOTE_STYLE_MODES.includes(m)) throw new Error(`文风模式只能是 companion 或 work，收到：${m || '空'}`)
  return m
}
function normStatus(v) {
  const s = String(v ?? '').trim()
  if (!NOTE_STYLE_STATUSES.includes(s)) throw new Error(`文风状态只能是 draft / applied / revoked，收到：${s || '空'}`)
  return s
}

// 合法目标：pending:<id>:<title|body|result> 与 journal:<YYYY-MM-DD>:<第几条 bullet，从 1 起>。
export function parseNoteTarget(targetId) {
  const t = String(targetId ?? '').trim()
  let m = t.match(/^pending:([A-Za-z0-9][A-Za-z0-9_-]*):(title|body|result)$/)
  if (m) return { kind: 'pending', target: m[1], field: m[2], canonical: t }
  m = t.match(/^journal:(\d{4}-\d{2}-\d{2}):([1-9]\d*)$/)
  if (m) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(m[1]) || Number.isNaN(Date.parse(m[1] + 'T00:00:00Z'))) throw new Error(`小账本日期不合法：${m[1]}`)
    return { kind: 'journal', target: m[1], field: 'body', index: Number(m[2]), canonical: t }
  }
  throw new Error('文风目标不合法：只接受 pending:<id>:<title|body|result> 或 journal:<YYYY-MM-DD>:<序号>')
}

function normalizeRow(row, i) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`挂念/小账本文风账第 ${i + 1} 行不是对象`)
  if (row.version !== 1 || row.type !== 'note_style_version') throw new Error(`挂念/小账本文风账第 ${i + 1} 行 version/type 不对`)
  const parsed = parseNoteTarget(row.targetId)
  if (row.kind !== parsed.kind || row.field !== parsed.field) throw new Error(`挂念/小账本文风账第 ${i + 1} 行目标与 kind/field 不一致`)
  normMode(row.mode)
  normStatus(row.status)
  if (!Number.isInteger(row.styleVersion) || row.styleVersion < 1) throw new Error(`挂念/小账本文风账第 ${i + 1} 行 styleVersion 不对`)
  if (typeof row.sourceSha !== 'string' || !/^[0-9a-f]{64}$/.test(row.sourceSha)) throw new Error(`挂念/小账本文风账第 ${i + 1} 行 sourceSha 不对`)
  if (row.status !== 'revoked' && (typeof row.text !== 'string' || !row.text.trim())) throw new Error(`挂念/小账本文风账第 ${i + 1} 行缺文风正文`)
  return row
}

export function readNoteStyleRows(root) {
  const text = readText(root, NOTE_STYLE_LEDGER_PATH)
  if (text === null) return []
  const rows = []
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim()
    if (!t) return
    let obj
    try { obj = JSON.parse(t) } catch { throw new Error(`挂念/小账本文风账第 ${i + 1} 行不是合法 JSON`) }
    rows.push(normalizeRow(obj, i))
  })
  return rows
}

export function foldNoteStyleRows(rows) {
  const latest = new Map(); const history = new Map(); const effective = new Map()
  for (const r of rows) {
    if (r.type !== 'note_style_version') continue
    const key = `${r.targetId}::${r.mode}`
    latest.set(key, r)
    if (!history.has(key)) history.set(key, [])
    history.get(key).push(r)
    if (r.status === 'applied') effective.set(key, r)
    else if (r.status === 'revoked' && effective.get(key) && effective.get(key).styleVersion === r.styleVersion) effective.delete(key)
  }
  return { latest, history, effective }
}
export function noteStyleKey(targetId, mode) { return `${parseNoteTarget(targetId).canonical}::${normMode(mode)}` }

// 把 journal markdown 拆成逐条 bullet；序号从 1 起，和文件内 bullet 顺序一一对应。
export function parseJournalBullets(markdown) {
  const entries = []; let index = 0
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    if (!line.startsWith('- ')) continue
    index += 1
    const raw = line.replace(/^- /, '')
    const m = raw.match(/^((?:\d{2}-\d{2}\s+)?\d{2}:\d{2}\s+(?:\[[^\]]*\]\s*)*(?:session-[0-9a-f]+\s+)?)(.*)$/)
    entries.push({ index, raw, prefix: m ? m[1] : '', body: m ? m[2] : raw })
  }
  return entries
}

export function noteTargetRaw(root, targetId) {
  const t = parseNoteTarget(targetId)
  if (t.kind === 'pending') {
    const rec = findPending(root, t.target)
    if (!rec) throw new Error(`找不到挂念：${t.target}`)
    const raw = String(rec[t.field] ?? '')
    return { ...t, raw, targetId: t.canonical }
  }
  const markdown = readJournal(root, t.target)
  if (markdown === null || markdown === undefined) throw new Error(`找不到小账本：${t.target}`)
  const entry = parseJournalBullets(markdown).find((e) => e.index === t.index)
  if (!entry) throw new Error(`小账本 ${t.target} 没有第 ${t.index} 条`)
  return { ...t, raw: entry.body, targetId: t.canonical, prefix: entry.prefix }
}

// 当前生效稿：来自最近一份 still-applied 版本，且 raw 文本 sha 与 sourceSha 一致。
export function resolveNoteStyle(root, targetId, rawText, mode, { folded } = {}) {
  const f = folded || foldNoteStyleRows(readNoteStyleRows(root))
  return resolveNoteStyleWithFolded(root, targetId, rawText, mode, f)
}
export function resolveNoteStyleWithFolded(root, targetId, rawText, mode, folded) {
  const t = parseNoteTarget(targetId); const m = normMode(mode)
  const key = `${t.canonical}::${m}`
  const latest = folded.latest.get(key) || null
  const effectiveRow = (folded.effective && folded.effective.get(key)) || null
  const rawSha = rawText ? sha(rawText) : null
  if (!rawText || !latest) return { targetId: t.canonical, status: rawText ? 'original' : 'none', applied: false, record: null, latest, effective: null, pendingDraft: null, rawSha, styleVersion: 0, styleId: null, text: rawText || '' }
  const pendingDraft = latest.status === 'draft' ? latest : null
  if (!effectiveRow) {
    return { targetId: t.canonical, status: latest.status === 'revoked' ? 'revoked' : 'original', applied: false, record: null, latest, effective: null, pendingDraft, rawSha, styleVersion: latest.styleVersion, styleId: latest.id, text: rawText, note: latest.status === 'revoked' ? '该模式最新文风稿已撤回，使用原文' : '该模式最新文风稿仍是草案，未生效，使用原文' }
  }
  const pendingNote = pendingDraft ? `有新的待核对草稿 v${pendingDraft.styleVersion}；批准前继续沿用已生效文风 v${effectiveRow.styleVersion}` : ''
  if (!rawSha || rawSha !== effectiveRow.sourceSha) {
    return { targetId: t.canonical, status: 'stale', applied: false, record: null, latest, effective: effectiveRow, pendingDraft, rawSha, styleVersion: effectiveRow.styleVersion, styleId: effectiveRow.id, staleReason: '原文已变化，已批准文风不是基于当前原文；回退原文', text: rawText, ...(pendingDraft ? { note: pendingNote } : {}) }
  }
  return { targetId: t.canonical, status: 'applied', applied: true, record: effectiveRow, latest, effective: effectiveRow, pendingDraft, rawSha, styleVersion: effectiveRow.styleVersion, styleId: effectiveRow.id, text: effectiveRow.text, ...(pendingDraft ? { note: pendingNote } : {}) }
}
function nextStyleVersion(folded, targetId, mode) {
  const hist = folded.history.get(`${parseNoteTarget(targetId).canonical}::${mode}`) || []
  return hist.reduce((mx, r) => Math.max(mx, Number(r.styleVersion) || 0), 0) + 1
}

export function stageNoteStyle(root, { targetId, mode, text, editor = '曦宝', reason = '', now = new Date(), source = 'manual' } = {}) {
  const m = normMode(mode); const rawInfo = noteTargetRaw(root, targetId)
  if (!rawInfo.raw.trim()) throw new Error(`目标原文为空，不能登记文风稿：${rawInfo.canonical}`)
  const body = clean(text, rawInfo.kind === 'journal' ? 6000 : 8000)
  if (!body) throw new Error('文风稿正文不能为空')
  if (rawInfo.kind === 'journal' && /\n/.test(body)) throw new Error('小账本文风稿保持单行；不要写入换行')
  const folded = foldNoteStyleRows(readNoteStyleRows(root))
  const row = {
    version: 1, type: 'note_style_version', id: `note-style-${crypto.randomUUID()}`,
    targetId: rawInfo.canonical, kind: rawInfo.kind, field: rawInfo.field, mode: m,
    styleVersion: nextStyleVersion(folded, rawInfo.canonical, m), status: 'draft',
    sourceSha: sha(rawInfo.raw), text: body,
    editor: clean(editor, 80) || '曦宝', reason: clean(reason, 500), at: toIso(now), source: clean(source, 80) || 'manual',
  }
  appendJsonl(root, NOTE_STYLE_LEDGER_PATH, row)
  return { ok: true, row, key: `${rawInfo.canonical}::${m}` }
}

export function setNoteStyleStatus(root, { targetId, mode, status, editor = '曦宝', reason = '', now = new Date(), expectStyleVersion = null } = {}) {
  const m = normMode(mode); const st = normStatus(status); const rawInfo = noteTargetRaw(root, targetId)
  const folded = foldNoteStyleRows(readNoteStyleRows(root))
  const key = `${rawInfo.canonical}::${m}`; const latest = folded.latest.get(key)
  if (!latest) throw new Error(`还没有 ${rawInfo.canonical} 的 ${m} 文风稿，不能改成 ${st}`)
  if (expectStyleVersion !== null && expectStyleVersion !== latest.styleVersion) throw new Error(`文风版本已变化（期望 ${expectStyleVersion}，账本最新 ${latest.styleVersion}），请重读`)
  if (st === 'applied' && latest.status !== 'draft') throw new Error(`只有最新草稿能生效；当前最新状态是 ${latest.status}`)
  if (st === 'applied' && sha(rawInfo.raw) !== latest.sourceSha) throw new Error('原文已变化，草稿已失效；请重新登记文风稿')
  const row = {
    version: 1, type: 'note_style_version', id: `note-style-${crypto.randomUUID()}`,
    targetId: rawInfo.canonical, kind: rawInfo.kind, field: rawInfo.field, mode: m,
    styleVersion: latest.styleVersion, status: st, sourceSha: latest.sourceSha,
    ...(st === 'revoked' ? {} : { text: latest.text || '' }),
    editor: clean(editor, 80) || '曦宝', reason: clean(reason, 500), at: toIso(now), supersedesStatusOf: latest.id,
  }
  appendJsonl(root, NOTE_STYLE_LEDGER_PATH, row)
  return { ok: true, row, key }
}

function metaOf(res) {
  return {
    status: res.status, applied: res.applied, styleVersion: res.styleVersion || 0, styleId: res.styleId || null,
    hasDraft: !!res.pendingDraft, stale: res.status === 'stale', note: res.note || res.staleReason || '',
  }
}

export function decoratePendingNote(root, p, mode, folded = foldNoteStyleRows(readNoteStyleRows(root))) {
  const out = { ...p }; const style = { mode, fields: {}, anyApplied: false, hasDraft: false, stale: false }
  for (const field of ['title', 'body', 'result']) {
    const raw = String(p[field] ?? '')
    out[`raw${field[0].toUpperCase() + field.slice(1)}`] = raw
    if (!raw) { style.fields[field] = { status: 'none', applied: false, styleVersion: 0, styleId: null, hasDraft: false, stale: false, note: '' }; continue }
    const res = resolveNoteStyleWithFolded(root, `pending:${p.id}:${field}`, raw, mode, folded)
    out[field] = res.text
    style.fields[field] = metaOf(res)
    if (res.applied) style.anyApplied = true
    if (res.pendingDraft) style.hasDraft = true
    if (res.status === 'stale') style.stale = true
  }
  out.style = style
  return out
}

export function decorateJournalDay(root, day, markdown, mode, folded = foldNoteStyleRows(readNoteStyleRows(root))) {
  const entries = parseJournalBullets(markdown).map((entry) => {
    const res = resolveNoteStyleWithFolded(root, `journal:${day}:${entry.index}`, entry.body, mode, folded)
    return { ...entry, text: res.text, style: metaOf(res) }
  })
  return { day, entries, anyApplied: entries.some((e) => e.style.applied), hasDraft: entries.some((e) => e.style.hasDraft), stale: entries.some((e) => e.style.stale) }
}

export function noteStyleReport(root) {
  const rows = readNoteStyleRows(root); const folded = foldNoteStyleRows(rows)
  const latest = [...folded.latest.values()]; const counts = { draft: 0, applied: 0, revoked: 0 }
  for (const r of latest) counts[r.status] += 1
  return { ledgerPath: NOTE_STYLE_LEDGER_PATH, rows: rows.length, keys: latest.length, counts, latest }
}

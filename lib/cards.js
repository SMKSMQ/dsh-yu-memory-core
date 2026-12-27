// 旧卡维护（v0.25）：只服务非豁免的在役旧卡。
// 权属：这是助手的记忆；用户可协助维护普通卡，豁免卡对他永远只读。
// 豁免卡可以随插件大版本做“结构升级”（migrateCardSchema），但升级不是内容维护：
// 只补结构字段/迁格式，不动正文、标题、语义、权重、状态与豁免身份，也不增加内容 revision。
//
// 所有内容维护都走同一条闸门：
//   查重(requestId) → 读现卡 → 拒豁免/冲突 → 存改前原文快照 → 原子换入 → 追加维护账 → 重算索引与权重。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  PATHS, TONES, isPlainObject, isExempt, exemptReason, dayStamp,
} from './contract.js'
import {
  resolveInRoot, readText, readJsonl, writeNewFile, writeTextAtomic, appendJsonl,
} from './boundary.js'
import { parseFrontmatter } from './retrieve.js'
import { rebuildIndex, buildWeightLedger } from './maintain.js'

export class MaintenanceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MaintenanceError'
    this.code = code
  }
}
const fail = (code, message) => { throw new MaintenanceError(code, message) }

export const CARD_STATUSES = Object.freeze(['active', 'archived', 'retired'])
export const CARD_SCHEMA_VERSION = 1
const BASE_FIELDS = Object.freeze(['title', 'body', 'weight', 'tone', 'clues'])
const EDITABLE = Object.freeze({
  anchor: new Set([...BASE_FIELDS, 'topic', 'scene']),
  knowledge: new Set([...BASE_FIELDS, 'section', 'tag', 'source', 'useWhen', 'notWhen']),
})
const MAX_REASON = 500

/* ------------------------------------------------ 基础 ---- */
const pad = (n, w = 2) => String(n).padStart(w, '0')
export function localIso(d = new Date()) {
  const t = d instanceof Date ? d : new Date(d)
  if (!Number.isFinite(t.getTime())) fail('BAD_TIME', '时间不合法')
  const off = -t.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
}
function fileStamp(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`
}
function asDate(v) {
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v ?? Date.now())
  if (!Number.isFinite(d.getTime())) fail('BAD_TIME', '时间不合法')
  return d
}
function sha(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex') }
function safePart(s) { return String(s).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'card' }
function reqId(v) {
  if (v === undefined || v === null || v === '') return ''
  if (typeof v !== 'string' || !v.trim() || v.length > 160) fail('BAD_REQUEST_ID', 'requestId 须为不超过160字的非空字符串')
  return v.trim()
}
function textField(v, label, { required = true, max = 2000 } = {}) {
  if (typeof v !== 'string') fail('BAD_FIELD', `${label}须为文本`)
  const s = v.trim()
  if (required && !s) fail('BAD_FIELD', `${label}不能为空`)
  if (s.length > max) fail('BAD_FIELD', `${label}过长（上限 ${max} 字）`)
  return s
}
function normalizeClues(v) {
  let arr
  if (Array.isArray(v)) arr = v
  else if (typeof v === 'string') arr = v.split(/[,，、\n]+/)
  else fail('BAD_FIELD', 'clues 须为字符串数组')
  const out = []
  for (const raw of arr) {
    if (typeof raw !== 'string') fail('BAD_FIELD', '线索须为文本')
    const s = raw.trim()
    if (!s) continue
    if (s.length > 40) fail('BAD_FIELD', `单条线索过长（上限40字）：${s.slice(0, 20)}…`)
    if (!out.includes(s)) out.push(s)
  }
  if (out.length > 20) fail('BAD_FIELD', '线索最多保留20条')
  return out
}

/* ------------------------------------------------ 读写卡片 ---- */
function readAllRaw(root) {
  const out = []
  for (const spec of [
    { dir: PATHS.anchorsDir, kind: 'anchor' },
    { dir: PATHS.knowledgeEntriesDir, kind: 'knowledge' },
  ]) {
    const abs = resolveInRoot(root, spec.dir)
    if (!fs.existsSync(abs)) continue
    for (const name of fs.readdirSync(abs).filter((n) => /\.md$/i.test(n)).sort()) {
      const file = `${spec.dir}/${name}`
      const text = readText(root, file)
      if (text === null) continue
      const { meta, body } = parseFrontmatter(text)
      const id = String(meta.id || name.replace(/\.md$/i, ''))
      const status = String(meta.status || 'active')
      const raw = {
        id, kind: spec.kind, file, text, meta, body, status,
        revision: Number.isInteger(Number(meta.revision)) && Number(meta.revision) >= 1 ? Number(meta.revision) : 1,
      }
      raw.projected = {
        id, kind: spec.kind, title: String(meta.title || id), topic: String(meta.topic || ''),
        weight: Number(meta.weight), tone: String(meta.tone || ''), status,
        exempt: meta.exempt === undefined || meta.exempt === null ? 'none' : meta.exempt,
      }
      raw.exemptReason = exemptReason(raw.projected)
      raw.exempt = raw.exemptReason !== null
      out.push(raw)
    }
  }
  return out
}
function findRaw(root, id) {
  if (typeof id !== 'string' || !id.trim()) fail('BAD_CARD_ID', '卡片 id 不能为空')
  const hits = readAllRaw(root).filter((c) => c.id === id)
  if (hits.length === 0) fail('CARD_NOT_FOUND', `找不到卡片：${id}`)
  if (hits.length > 1) fail('DUPLICATE_CARD', `卡片 id 重复：${id}`)
  return hits[0]
}
function yamlValue(v) {
  if (Array.isArray(v) || (v && typeof v === 'object')) return JSON.stringify(v)
  if (typeof v === 'string') return JSON.stringify(v)
  if (v === null) return 'null'
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(String(v ?? ''))
}
export function serializeCard(meta, body) {
  const lines = ['---']
  for (const [k, v] of Object.entries(meta)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(k) || v === undefined) continue
    lines.push(`${k}: ${yamlValue(v)}`)
  }
  return `${lines.join('\n')}\n---\n\n${String(body ?? '').trim()}\n`
}
function state(raw, text = raw.text) {
  const { meta } = parseFrontmatter(text)
  return {
    status: String(meta.status || 'active'),
    revision: Number.isInteger(Number(meta.revision)) && Number(meta.revision) >= 1 ? Number(meta.revision) : 1,
    sha256: sha(text),
    title: String(meta.title || raw.id),
    weight: Number(meta.weight),
  }
}
function assertNotExempt(raw) {
  if (raw.exempt) {
    fail('EXEMPT_READONLY', `「${raw.projected.title}」是助手的豁免记忆（${raw.exemptReason}），用户不能维护；豁免卡只随插件做结构升级。`)
  }
}
function assertActive(raw) {
  if (raw.status !== 'active') fail('NOT_ACTIVE', `卡片当前为 ${raw.status}，不是在役状态`)
}
function saveSnapshot(root, raw, action, now) {
  const dir = `${PATHS.historyCardsDir}/${safePart(raw.id)}`
  const base = `${fileStamp(now)}-${action}`
  let rel = `${dir}/${base}.md`
  let n = 1
  while (fs.existsSync(resolveInRoot(root, rel))) rel = `${dir}/${base}-${n++}.md`
  writeNewFile(root, rel, raw.text)
  return rel
}
function maintenanceFile(now) { return `${PATHS.maintenanceLogDir}/${dayStamp(now)}.jsonl` }
function readMaintenance(root) {
  const abs = resolveInRoot(root, PATHS.maintenanceLogDir)
  if (!fs.existsSync(abs)) return []
  const rows = []
  for (const f of fs.readdirSync(abs).filter((n) => n.endsWith('.jsonl')).sort()) {
    rows.push(...readJsonl(root, `${PATHS.maintenanceLogDir}/${f}`))
  }
  return rows
}
function replayFor(root, requestId, expected) {
  if (!requestId) return null
  const prev = readMaintenance(root).find((r) => r && r.requestId === requestId)
  if (!prev) return null
  for (const k of ['action', 'cardId']) {
    if (expected[k] !== undefined && prev[k] !== expected[k]) {
      fail('REQUEST_CONFLICT', `requestId 已被另一次维护使用：${requestId}`)
    }
  }
  if (expected.rollbackOf !== undefined && prev.rollbackOf !== expected.rollbackOf) {
    fail('REQUEST_CONFLICT', `requestId 已被另一次维护使用：${requestId}`)
  }
  return prev
}
function refreshDerived(root, now, cfg) {
  try {
    rebuildIndex(root, { now })
    buildWeightLedger(root, { now, cfg: cfg || {} })
  } catch (e) {
    fail('DERIVED_REFRESH_FAILED', `卡片已维护并记账，但派生账重算失败：${e.message}`)
  }
}
function logRecord(root, day, rec) { appendJsonl(root, maintenanceFile(day), rec) }
function newLogId(now) { return `mnt-${fileStamp(now)}-${crypto.randomBytes(3).toString('hex')}` }

/* ------------------------------------------------ 编辑 ---- */
export function editCard(root, cardId, patch, opts = {}) {
  const now = asDate(opts.now)
  const requestId = reqId(opts.requestId)
  const replay = replayFor(root, requestId, { action: 'edit', cardId })
  if (replay) return { ok: true, replay: true, record: replay, card: readAllRaw(root).find((c) => c.id === cardId) || null }
  const raw = findRaw(root, cardId)
  assertNotExempt(raw)
  assertActive(raw)
  if (opts.expectedRevision !== undefined && Number(opts.expectedRevision) !== raw.revision) {
    fail('REVISION_CONFLICT', `卡片已被改过（现在 rev ${raw.revision}，你基于 rev ${opts.expectedRevision}）；请刷新后再改`)
  }
  if (!isPlainObject(patch)) fail('BAD_PATCH', '修改内容须为字段对象')
  const allowed = EDITABLE[raw.kind]
  if (!allowed) fail('BAD_KIND', `不认识的卡片类型：${raw.kind}`)
  const nextMeta = { ...raw.meta }
  let nextBody = raw.body
  const changedFields = []
  for (const [k, value] of Object.entries(patch)) {
    if (!allowed.has(k)) fail('FIELD_NOT_EDITABLE', `字段 ${k} 不允许通过旧卡编辑修改`)
    if (k === 'body') {
      const v = textField(value, '正文', { required: true, max: 30000 })
      if (v !== raw.body) { nextBody = v; changedFields.push('body') }
    } else if (k === 'title') {
      const v = textField(value, '标题', { required: true, max: 200 })
      if (v !== String(raw.meta.title ?? '')) { nextMeta.title = v; changedFields.push('title') }
    } else if (k === 'weight') {
      if (!Number.isInteger(value) || value < 1 || value > 5) fail('BAD_FIELD', '权重须为 1–5 的整数')
      if (value !== Number(raw.meta.weight)) { nextMeta.weight = value; changedFields.push('weight') }
    } else if (k === 'tone') {
      const v = textField(value, '语气', { required: false, max: 20 })
      if (v && !TONES.includes(v)) fail('BAD_FIELD', `语气只能是：${TONES.join('、')}（或留空）`)
      if (v !== String(raw.meta.tone ?? '')) { nextMeta.tone = v; changedFields.push('tone') }
    } else if (k === 'clues') {
      const v = normalizeClues(value)
      if (JSON.stringify(v) !== JSON.stringify((raw.meta.clues || []))) { nextMeta.clues = v; changedFields.push('clues') }
    } else {
      const limits = { topic: [true, 60], scene: [false, 800], section: [false, 60], tag: [false, 80], source: [false, 4000], useWhen: [true, 2000], notWhen: [false, 2000] }
      const [required, max] = limits[k] || [false, 2000]
      const v = textField(value, k, { required, max })
      if (v !== String(raw.meta[k] ?? '')) { nextMeta[k] = v; changedFields.push(k) }
    }
  }
  if (changedFields.length === 0) fail('NO_CHANGES', '没有实际改动，无需保存')
  const projected = { ...raw.projected, title: String(nextMeta.title ?? raw.id), topic: String(nextMeta.topic ?? ''), weight: Number(nextMeta.weight), tone: String(nextMeta.tone ?? '') }
  if (isExempt(projected)) fail('EXEMPT_CHANGE_FORBIDDEN', '普通编辑不能把卡片改成豁免卡（如权重5、身份/关系类主题）；豁免身份不是维护字段')
  const at = localIso(now)
  nextMeta.revision = raw.revision + 1
  nextMeta.updatedAt = at
  const nextText = serializeCard(nextMeta, nextBody)
  const before = { ...state(raw), historyFile: saveSnapshot(root, raw, 'edit', now) }
  writeTextAtomic(root, raw.file, nextText)
  const after = state(raw, nextText)
  const rec = {
    id: newLogId(now), at, action: 'edit', cardId: raw.id, kind: raw.kind,
    batchId: opts.batchId ? String(opts.batchId) : null, reason: textField(opts.reason ?? '', '修改原因', { required: false, max: MAX_REASON }),
    requestId: requestId || null, before, after, changedFields,
  }
  logRecord(root, now, rec)
  refreshDerived(root, now, opts.cfg)
  return { ok: true, replay: false, record: rec, card: readAllRaw(root).find((c) => c.id === raw.id) }
}

/* ------------------------------------------------ 归档 / 退役 / 恢复 ---- */
function requireReason(v) { return textField(v, '原因', { required: true, max: MAX_REASON }) }
function transition(root, action, cardId, opts = {}) {
  const now = asDate(opts.now)
  const requestId = reqId(opts.requestId)
  const replay = replayFor(root, requestId, { action, cardId })
  if (replay) return { ok: true, replay: true, record: replay, card: readAllRaw(root).find((c) => c.id === cardId) || null }
  const raw = findRaw(root, cardId)
  assertNotExempt(raw)
  if (opts.expectedRevision !== undefined && Number(opts.expectedRevision) !== raw.revision) {
    fail('REVISION_CONFLICT', `卡片已被改过（现在 rev ${raw.revision}，你基于 rev ${opts.expectedRevision}）；请刷新后再操作`)
  }
  if (action === 'archive') {
    assertActive(raw)
    opts.reason = requireReason(opts.reason)
  } else if (action === 'retire') {
    assertActive(raw)
    opts.reason = requireReason(opts.reason)
  } else if (action === 'restore') {
    if (raw.status === 'retired') fail('RETIRED_NOT_RESTORABLE', '退役卡正常不直接恢复在役；误操作请用维护账回退到退役前版本')
    if (raw.status !== 'archived') fail('NOT_ARCHIVED', '只有归档卡可以恢复在役')
    opts.reason = textField(opts.reason ?? '恢复在役', '原因', { required: true, max: MAX_REASON })
  } else fail('BAD_ACTION', `不认识的维护动作：${action}`)
  let supersededBy = ''
  if (action === 'retire' && opts.supersededBy) {
    supersededBy = textField(opts.supersededBy, '替代卡 id', { required: true, max: 100 })
    if (supersededBy === raw.id) fail('BAD_FIELD', '替代卡不能是它自己')
    const target = findRaw(root, supersededBy)
    if (target.status !== 'active') fail('BAD_FIELD', `替代卡必须在役：${supersededBy}`)
  }
  const nextMeta = { ...raw.meta, revision: raw.revision + 1, updatedAt: localIso(now) }
  if (action === 'archive' || action === 'retire') {
    nextMeta.status = action === 'archive' ? 'archived' : 'retired'
    nextMeta.statusAt = localIso(now)
    nextMeta.statusReason = opts.reason
    if (opts.batchId) nextMeta.statusBatch = String(opts.batchId)
    if (action === 'retire' && supersededBy) nextMeta.supersededBy = supersededBy
  } else {
    nextMeta.status = 'active'
    delete nextMeta.statusAt
    delete nextMeta.statusReason
    delete nextMeta.statusBatch
  }
  const nextText = serializeCard(nextMeta, raw.body)
  const before = { ...state(raw), historyFile: saveSnapshot(root, raw, action, now) }
  writeTextAtomic(root, raw.file, nextText)
  const after = state(raw, nextText)
  const rec = {
    id: newLogId(now), at: localIso(now), action, cardId: raw.id, kind: raw.kind,
    batchId: opts.batchId ? String(opts.batchId) : null, reason: opts.reason,
    requestId: requestId || null, before, after,
    ...(supersededBy ? { supersededBy } : {}),
  }
  logRecord(root, now, rec)
  refreshDerived(root, now, opts.cfg)
  return { ok: true, replay: false, record: rec, card: readAllRaw(root).find((c) => c.id === raw.id) }
}
export function archiveCard(root, cardId, opts = {}) { return transition(root, 'archive', cardId, opts) }
export function retireCard(root, cardId, opts = {}) { return transition(root, 'retire', cardId, opts) }
export function restoreCard(root, cardId, opts = {}) { return transition(root, 'restore', cardId, opts) }

/* ------------------------------------------------ 查询与回退 ---- */
export function listMaintenance(root, { cardId, batchId, limit = 200 } = {}) {
  let rows = readMaintenance(root)
  if (cardId) rows = rows.filter((r) => r.cardId === cardId)
  if (batchId) rows = rows.filter((r) => r.batchId === batchId)
  return rows.slice(-Math.max(1, Math.min(2000, Number(limit) || 200)))
}
export function listAllCards(root, { status = null } = {}) {
  return readAllRaw(root).filter((c) => !status || c.status === status).map((c) => ({
    id: c.id, kind: c.kind, title: String(c.meta.title || c.id), status: c.status,
    revision: c.revision, weight: Number(c.meta.weight), topic: String(c.meta.topic || ''),
    section: String(c.meta.section || ''), createdAt: String(c.meta.createdAt || c.meta.created || ''),
    updatedAt: String(c.meta.updatedAt || ''), statusAt: String(c.meta.statusAt || ''),
    statusReason: String(c.meta.statusReason || ''), statusBatch: String(c.meta.statusBatch || ''),
    supersededBy: String(c.meta.supersededBy || ''), exemptReason: c.exemptReason || 'none',
    exempt: c.exempt, file: c.file,
  }))
}
export function listCardHistory(root, cardId) {
  const abs = resolveInRoot(root, `${PATHS.historyCardsDir}/${safePart(cardId)}`)
  if (!fs.existsSync(abs)) return []
  return fs.readdirSync(abs).filter((n) => n.endsWith('.md')).sort().map((name) => {
    const m = name.match(/^\d{8}-\d{6}-\d{3}-([a-z-]+?)(?:-\d+)?\.md$/)
    return { name, action: m ? m[1] : 'unknown', path: `${PATHS.historyCardsDir}/${safePart(cardId)}/${name}` }
  })
}
export function rollbackMaintenance(root, { logId, requestId, allowOverwrite = false, reason, now = new Date(), cfg = {} } = {}) {
  const at = asDate(now)
  const rid = reqId(requestId)
  const replay = replayFor(root, rid, { action: 'rollback', rollbackOf: logId })
  if (replay) return { ok: true, replay: true, record: replay, card: readAllRaw(root).find((c) => c.id === replay.cardId) || null }
  const target = readMaintenance(root).find((r) => r && r.id === logId)
  if (!target) fail('LOG_NOT_FOUND', `找不到维护记录：${logId}`)
  if (!target.before?.historyFile) fail('HISTORY_MISSING', '这条记录没有可用的改前快照')
  const raw = findRaw(root, target.cardId)
  assertNotExempt(raw)
  if (raw.text && sha(raw.text) !== target.after?.sha256 && !allowOverwrite) {
    fail('ROLLBACK_CONFLICT', '这张卡在这条维护之后又被改动过；默认不覆盖。若确定回到那条记录前的版本，请明确带上 allowOverwrite 再回退。')
  }
  const targetText = readText(root, target.before.historyFile)
  if (targetText === null) fail('HISTORY_MISSING', `快照原文不存在：${target.before.historyFile}`)
  const snapRel = saveSnapshot(root, raw, 'rollback', at)
  const before = { ...state(raw), historyFile: snapRel }
  writeTextAtomic(root, raw.file, targetText)
  const after = state(raw, targetText)
  const rec = {
    id: newLogId(at), at: localIso(at), action: 'rollback', rollbackOf: target.id, cardId: raw.id, kind: raw.kind,
    batchId: target.batchId || null,
    reason: textField(reason ?? `回退到 ${target.id} 之前`, '原因', { required: true, max: MAX_REASON }),
    requestId: rid || null, before, after, allowOverwrite: !!allowOverwrite,
  }
  logRecord(root, at, rec)
  refreshDerived(root, at, cfg)
  return { ok: true, replay: false, record: rec, card: readAllRaw(root).find((c) => c.id === raw.id) }
}
export function rollbackBatch(root, { batchId, requestId, allowPartial = false, reason, now = new Date(), cfg = {} } = {}) {
  if (!batchId) fail('BAD_FIELD', 'batchId 不能为空')
  const records = readMaintenance(root).filter((r) => r && r.batchId === batchId && r.action !== 'rollback')
  if (records.length === 0) fail('LOG_NOT_FOUND', `找不到批次：${batchId}`)
  // 每张卡取该批最后一次记录，按逆序回退。
  const latest = new Map()
  for (const r of records) latest.set(r.cardId, r)
  const ordered = [...latest.values()].reverse()
  const all = readAllRaw(root)
  const conflicts = []
  for (const r of ordered) {
    const raw = all.find((c) => c.id === r.cardId)
    if (!raw || raw.exempt || raw.text && sha(raw.text) !== r.after?.sha256) conflicts.push(r.cardId)
  }
  if (conflicts.length && !allowPartial) {
    return { ok: false, code: 'ROLLBACK_CONFLICT', conflicts, rolledBack: [] }
  }
  const rolledBack = []
  for (const r of ordered) {
    if (conflicts.includes(r.cardId)) continue
    const res = rollbackMaintenance(root, { logId: r.id, requestId: requestId ? `${requestId}:${r.id}` : undefined, reason: reason ?? `整批回退 ${batchId}`, now: asDate(now), cfg })
    rolledBack.push({ cardId: r.cardId, record: res.record })
  }
  return { ok: conflicts.length === 0, conflicts, rolledBack }
}

/* ------------------------------------------------ 结构升级（含豁免卡） ---- */
// 版本 N 的迁移只处理格式/元数据，不准读写正文语义，不准动 exempt/weight/title/status/revision。
const MIGRATIONS = Object.freeze({
  1(meta) {
    if (Number(meta.cardSchemaVersion) >= 1) return null
    return { ...meta, cardSchemaVersion: 1 }
  },
})
export function migrateCardSchema(root, { toVersion = CARD_SCHEMA_VERSION, requestId, dryRun = false, now = new Date(), cfg = {} } = {}) {
  const at = asDate(now)
  const rid = reqId(requestId)
  const target = Number(toVersion)
  if (!Number.isInteger(target) || target < 1 || !MIGRATIONS[target]) fail('BAD_VERSION', `不支持的目标结构版本：${toVersion}`)
  const raws = readAllRaw(root).sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
  const planned = []
  for (const raw of raws) {
    let from = Number.isInteger(Number(raw.meta.cardSchemaVersion)) ? Number(raw.meta.cardSchemaVersion) : 0
    if (from >= target) continue
    let meta = { ...raw.meta }
    let version = from
    while (version < target) {
      version += 1
      if (!MIGRATIONS[version]) fail('BAD_VERSION', `缺少结构迁移步骤：${version}`)
      const next = MIGRATIONS[version](meta)
      if (next) meta = next
    }
    if (Number(meta.cardSchemaVersion) !== target) fail('MIGRATION_FAILED', `结构迁移未写入版本号：${raw.id}`)
    for (const protectedKey of ['id', 'title', 'weight', 'topic', 'tone', 'exempt', 'status', 'revision', 'updatedAt', 'createdAt', 'created', 'body']) {
      if (protectedKey === 'body') continue
      if (JSON.stringify(meta[protectedKey]) !== JSON.stringify(raw.meta[protectedKey])) fail('MIGRATION_UNSAFE', `结构迁移越权改动 ${protectedKey}：${raw.id}`)
    }
    planned.push({ raw, nextMeta: meta, from, to: target })
  }
  if (dryRun) return { ok: true, dryRun: true, targetVersion: target, upgraded: [], planned: planned.map((p) => ({ cardId: p.raw.id, kind: p.raw.kind, exempt: p.raw.exempt, from: p.from, to: p.to })) }
  const done = []
  const logRel = `${PATHS.migrationLogDir}/${dayStamp(at)}.jsonl`
  for (const p of planned) {
    const { raw } = p
    const before = { ...state(raw), historyFile: saveSnapshot(root, raw, 'schema-upgrade', at) }
    const nextText = serializeCard(p.nextMeta, raw.body)
    // 保真断言：结构升级不得动正文或受保护语义字段。
    const check = parseFrontmatter(nextText)
    if (check.body !== raw.body) fail('MIGRATION_UNSAFE', `结构迁移改了正文：${raw.id}`)
    writeTextAtomic(root, raw.file, nextText)
    const rec = {
      id: `mig-${fileStamp(at)}-${crypto.randomBytes(3).toString('hex')}`, at: localIso(at), action: 'schema-upgrade', cardId: raw.id, kind: raw.kind,
      exempt: raw.exempt, exemptReason: raw.exemptReason || 'none', fromVersion: p.from, toVersion: p.to,
      requestId: rid || null, batchId: null, reason: `结构迁移 ${p.from}→${p.to}（只升级元数据格式，不改内容）`, before, after: state(raw, nextText),
    }
    appendJsonl(root, logRel, rec)
    done.push({ cardId: raw.id, kind: raw.kind, exempt: raw.exempt, from: p.from, to: p.to, record: rec })
  }
  if (done.length) {
    try { rebuildIndex(root, { now: at }) } catch { /* 索引不参与结构升级成败 */ }
  }
  return { ok: true, dryRun: false, targetVersion: target, upgraded: done, planned: [] }
}
export function listMigrations(root, { limit = 200 } = {}) {
  const abs = resolveInRoot(root, PATHS.migrationLogDir)
  if (!fs.existsSync(abs)) return []
  const rows = []
  for (const f of fs.readdirSync(abs).filter((n) => n.endsWith('.jsonl')).sort()) rows.push(...readJsonl(root, `${PATHS.migrationLogDir}/${f}`))
  return rows.slice(-Math.max(1, Math.min(2000, Number(limit) || 200)))
}

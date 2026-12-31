// MEM-1 最小元数据（v0.31）：旁挂、可回退、只增的卡片状态账本。
// 设计目标：
// - 旧卡原文、权重、frontmatter 一律不改；所有 MEM-1 元数据只追加到 meta/cards.jsonl，按 cardId 取最后一条。
// - 每行自带审计：op / at / actor / reason / requestId / fromRevision / toRevision / changes。
// - 来源可信级：user_explicit(3) > user_relay(2) ≥ legacy_unknown(2) > assistant_inference(1) > external(0)；
//   低可信不能压高可信，外部资料不能入事实级；豁免卡只读，不写元数据操作。
// - 冲突不自动覆盖：拿不准只 markConflict 留痕；supersede 只允许可信级不低于旧卡的新卡（低可信不能压高可信，external 不入事实级）。
// - 这些函数默认不被线上召回调用：先临时库跑通，后真库迁移、再由后续条目接入检索/挂念。

import crypto from 'node:crypto'
import { loadCards } from './retrieve.js'
import { readText, appendJsonl } from './boundary.js'

export const MEM_META_PATH = 'meta/cards.jsonl'
export const MEM_META_VERSION = 1
export const MEM_STATUSES = Object.freeze(['active', 'superseded', 'archived'])
export const SOURCE_KINDS = Object.freeze(['user_explicit', 'user_relay', 'legacy_unknown', 'assistant_inference', 'external'])
export const SOURCE_LEVELS = Object.freeze({
  user_explicit: 3,
  user_relay: 2,
  legacy_unknown: 2,
  assistant_inference: 1,
  external: 0,
})
export const SOURCE_LABELS = Object.freeze({
  user_explicit: '用户亲口明确陈述',
  user_relay: '用户转述/讨论中的可能想法',
  legacy_unknown: '旧卡迁入·来源未单独登记',
  assistant_inference: '插件推断/自动摘要',
  external: '外部资料（只作参考，不入事实级）',
})
export const DEFAULT_CONFIDENCE = Object.freeze({
  user_explicit: 1,
  user_relay: 0.7,
  legacy_unknown: 0.5,
  assistant_inference: 0.4,
  external: 0.2,
})

const ANNOTATABLE = Object.freeze([
  'sourceKind', 'sourceEventId', 'sourceQuote', 'sourceCardId', 'recordedAt',
  'validFrom', 'validTo', 'appliesWhen', 'confidence',
])

export class MemMetaError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MemMetaError'
    this.code = code
  }
}
const fail = (code, message) => { throw new MemMetaError(code, message) }

const clone = (v) => JSON.parse(JSON.stringify(v))
const nowIsoOf = (v) => {
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v ?? Date.now())
  if (!Number.isFinite(d.getTime())) fail('BAD_TIME', '时间不合法')
  return d.toISOString()
}
const dateMs = (v) => {
  if (v === null || v === undefined || v === '') return null
  const t = Date.parse(String(v))
  if (!Number.isFinite(t)) fail('BAD_TIME', `时间不合法：${String(v)}`)
  return t
}
function optionalText(v, label, max) {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') fail('BAD_FIELD', `${label}须为文本`)
  const s = v.trim()
  if (!s) return null
  if (s.length > max) fail('BAD_FIELD', `${label}过长（上限 ${max} 字）`)
  return s
}
function normActor(v) {
  const s = optionalText(v, 'actor', 80)
  return s || '助手'
}
function normReason(v) {
  return optionalText(v, 'reason', 500) || ''
}
function normRequestId(v) {
  return optionalText(v, 'requestId', 160)
}
function optionalIso(v, label) {
  if (v === undefined || v === null || v === '') return null
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(String(v))
  if (!Number.isFinite(d.getTime())) fail('BAD_TIME', `${label}须是合法时间`)
  return d.toISOString()
}

export function defaultLegacyMeta(card) {
  const createdAt = card.createdAt && Number.isFinite(Date.parse(card.createdAt))
    ? new Date(card.createdAt).toISOString()
    : null
  return {
    cardId: card.id,
    kind: card.kind,
    status: 'active',
    sourceKind: 'legacy_unknown',
    sourceLevel: SOURCE_LEVELS.legacy_unknown,
    sourceEventId: card.eventId ? String(card.eventId) : null,
    sourceQuote: null,
    sourceCardId: null,
    recordedAt: createdAt,
    validFrom: null,
    validTo: null,
    appliesWhen: null,
    confidence: DEFAULT_CONFIDENCE.legacy_unknown,
    supersedes: [],
    supersededBy: null,
    conflictsWith: [],
    conflictNote: null,
    revision: 0,
    updatedAt: null,
  }
}

/* ------------------------------------------------ 读账本 ---- */

export function readMemMetaRows(root) {
  const text = readText(root, MEM_META_PATH)
  if (text === null) return []
  const rows = []
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim()
    if (!t) return
    let obj
    try {
      obj = JSON.parse(t)
    } catch {
      fail('META_LEDGER_CORRUPT', `元数据账第 ${i + 1} 行不是合法 JSON`)
    }
    if (!obj || typeof obj !== 'object' || typeof obj.cardId !== 'string' || !obj.cardId
      || !obj.meta || typeof obj.meta !== 'object' || Array.isArray(obj.meta)) {
      fail('META_LEDGER_CORRUPT', `元数据账第 ${i + 1} 行缺少 cardId/meta`)
    }
    rows.push(obj)
  })
  return rows
}

function foldMetaRows(rows) {
  const map = new Map()
  for (const r of rows) map.set(r.cardId, clone(r.meta))
  return map
}

function cardMap(root) {
  const { cards } = loadCards(root)
  const map = new Map()
  for (const c of cards) map.set(c.id, c)
  return map
}

function requireCard(cards, id) {
  if (typeof id !== 'string' || !id.trim()) fail('BAD_CARD_ID', '卡片 id 不能为空')
  const card = cards.get(id)
  if (!card) fail('CARD_NOT_FOUND', `找不到在役卡片：${id}`)
  return card
}
function assertWritableMetaCard(card) {
  if (card.exemptFlag) {
    fail('EXEMPT_READONLY', `「${card.title}」是助手的豁免记忆，MEM-1 元数据只读，不做改动。`)
  }
}

function diffMeta(before, after) {
  const changes = {}
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})])
  for (const k of keys) {
    if (['revision', 'updatedAt', 'cardId', 'kind'].includes(k)) continue
    const a = JSON.stringify(before?.[k] ?? null)
    const b = JSON.stringify(after?.[k] ?? null)
    if (a !== b) changes[k] = { from: clone(before?.[k] ?? null), to: clone(after?.[k] ?? null) }
  }
  return changes
}

function appendSnapshot(root, cardId, meta, audit) {
  const row = { version: MEM_META_VERSION, cardId, meta: clone(meta), audit }
  appendJsonl(root, MEM_META_PATH, row)
  return row
}

function findRequest(rows, requestId, op, expectedCardIds) {
  if (!requestId) return null
  const hits = rows.filter((r) => r.audit && r.audit.requestId === requestId)
  if (hits.length === 0) return null
  const hitIds = new Set(hits.map((r) => r.cardId))
  const sameOp = hits.every((r) => r.audit.op === op)
  const exact = hits.length === expectedCardIds.length && expectedCardIds.every((id) => hitIds.has(id))
  if (!sameOp || !exact) fail('REQUEST_CONFLICT', `requestId 已被另一次元数据操作使用：${requestId}`)
  return hits
}

function nextRevision(prev) {
  return (Number.isInteger(prev.revision) && prev.revision >= 0 ? prev.revision : 0) + 1
}

/* ------------------------------------------------ 迁移 ---- */

// 旧卡迁移：只给在役、非豁免卡写一份 legacy_unknown 初始元数据；不解释、不推断新事实；可重复跑，已存在则跳过。
export function bootstrapMemMeta(root, { now = new Date(), actor = 'MEM-1 迁移', apply = false } = {}) {
  const at = nowIsoOf(now)
  const rows = readMemMetaRows(root)
  const stored = foldMetaRows(rows)
  const cards = cardMap(root)
  const toCreate = []
  let exemptSkipped = 0
  let alreadyPresent = 0
  for (const card of cards.values()) {
    if (card.exemptFlag) { exemptSkipped++; continue }
    if (stored.has(card.id)) { alreadyPresent++; continue }
    const meta = defaultLegacyMeta(card)
    meta.revision = 1
    meta.updatedAt = at
    toCreate.push({ cardId: card.id, meta })
  }
  if (apply) {
    for (const item of toCreate) {
      appendSnapshot(root, item.cardId, item.meta, {
        op: 'bootstrap', at, actor: normActor(actor),
        reason: 'MEM-1 迁移：旧卡旁挂最小元数据，不改原文、不推断新事实',
        requestId: null, fromRevision: 0, toRevision: 1, changes: {},
      })
    }
  }
  return {
    ok: true, apply: !!apply, dryRun: !apply, now: at,
    totalActive: cards.size, exemptSkipped, alreadyPresent,
    toCreate: toCreate.length, created: apply ? toCreate.length : 0,
    ledgerPath: MEM_META_PATH, ledgerRowsBefore: rows.length,
    storedAfter: stored.size + (apply ? toCreate.length : 0),
  }
}

/* ------------------------------------------------ 标注 ---- */

export function annotateMemMeta(root, cardId, patch, opts = {}) {
  const at = nowIsoOf(opts.now ?? new Date())
  const req = normRequestId(opts.requestId)
  const actor = normActor(opts.actor)
  const reason = normReason(opts.reason)
  const cards = cardMap(root)
  const card = requireCard(cards, cardId)
  assertWritableMetaCard(card)
  const rows = readMemMetaRows(root)
  const stored = foldMetaRows(rows)
  const prev = stored.get(cardId) || defaultLegacyMeta(card)
  if (prev.status !== 'active') fail('META_NOT_ACTIVE', `卡片元数据当前为 ${prev.status}，只能标注 active 状态的卡`)
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('BAD_PATCH', 'patch 须为字段对象')
  const keys = Object.keys(patch)
  if (keys.length === 0) fail('EMPTY_PATCH', 'patch 至少要有 1 个字段')
  for (const k of keys) if (!ANNOTATABLE.includes(k)) fail('FIELD_NOT_ANNOTATABLE', `字段 ${k} 不能通过 annotate 修改`)
  const next = { ...prev, supersedes: [...prev.supersedes], conflictsWith: [...prev.conflictsWith] }
  const normalized = {}
  const kindChanged = Object.prototype.hasOwnProperty.call(patch, 'sourceKind')
  const confGiven = Object.prototype.hasOwnProperty.call(patch, 'confidence')
  for (const k of keys) {
    const v = patch[k]
    if (k === 'sourceKind') {
      if (!SOURCE_KINDS.includes(v)) fail('BAD_SOURCE_KIND', `sourceKind 必须是 ${SOURCE_KINDS.join(' / ')}`)
      next.sourceKind = v
      next.sourceLevel = SOURCE_LEVELS[v]
      normalized.sourceKind = v
    } else if (k === 'sourceEventId') {
      next.sourceEventId = optionalText(v, 'sourceEventId', 200)
      normalized.sourceEventId = next.sourceEventId
    } else if (k === 'sourceQuote') {
      next.sourceQuote = optionalText(v, 'sourceQuote', 2000)
      normalized.sourceQuote = next.sourceQuote
    } else if (k === 'sourceCardId') {
      next.sourceCardId = optionalText(v, 'sourceCardId', 160)
      normalized.sourceCardId = next.sourceCardId
    } else if (k === 'appliesWhen') {
      next.appliesWhen = optionalText(v, 'appliesWhen', 200)
      normalized.appliesWhen = next.appliesWhen
    } else if (k === 'recordedAt' || k === 'validFrom' || k === 'validTo') {
      next[k] = optionalIso(v, k)
      normalized[k] = next[k]
    } else if (k === 'confidence') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail('BAD_CONFIDENCE', 'confidence 须是 0–1 的数字')
      next.confidence = v
      normalized.confidence = v
    }
  }
  if (kindChanged && !confGiven) next.confidence = DEFAULT_CONFIDENCE[next.sourceKind]
  if (next.validFrom && next.validTo && dateMs(next.validFrom) >= dateMs(next.validTo)) {
    fail('BAD_VALIDITY', 'validFrom 必须早于 validTo')
  }
  // 幂等重放：同 requestId、同操作、同卡，且请求里写到的每个字段都与首次落账结果一致才算重放；载荷不一致要报冲突。
  const replay = findRequest(rows, req, 'annotate', [cardId])
  if (replay) {
    const rec = replay[replay.length - 1].meta
    for (const k of keys) {
      const got = rec[k] === undefined ? null : rec[k]
      const want = normalized[k] === undefined ? null : normalized[k]
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        fail('REQUEST_CONFLICT', `requestId 已被另一次不同内容的元数据操作使用：${req}`)
      }
    }
    return { ok: true, replay: true, cardId, record: clone(rec) }
  }
  next.revision = nextRevision(prev)
  next.updatedAt = at
  const changes = diffMeta(prev, next)
  appendSnapshot(root, cardId, next, {
    op: 'annotate', at, actor, reason, requestId: req,
    fromRevision: prev.revision, toRevision: next.revision, changes,
  })
  return { ok: true, replay: false, cardId, record: clone(next), changes }
}

/* ------------------------------------------------ 软失效 / 归档 / 冲突 ---- */

export function supersedeMemMeta(root, { oldCardId, newCardId, now = new Date(), reason = '', requestId, actor = '助手' } = {}) {
  const at = nowIsoOf(now)
  const req = normRequestId(requestId)
  const reasonText = normReason(reason)
  const actorText = normActor(actor)
  const cards = cardMap(root)
  const oldCard = requireCard(cards, oldCardId)
  const newCard = requireCard(cards, newCardId)
  assertWritableMetaCard(oldCard)
  assertWritableMetaCard(newCard)
  if (oldCardId === newCardId) fail('SELF_SUPERSEDE', '卡片不能取代它自己')
  const rows = readMemMetaRows(root)
  const replay = findRequest(rows, req, 'supersede', [oldCardId, newCardId])
  if (replay) {
    const get = (id) => clone(replay.find((r) => r.cardId === id).meta)
    return { ok: true, replay: true, old: get(oldCardId), new: get(newCardId) }
  }
  const stored = foldMetaRows(rows)
  const prevOld = stored.get(oldCardId) || defaultLegacyMeta(oldCard)
  const prevNew = stored.get(newCardId) || defaultLegacyMeta(newCard)
  if (prevOld.status !== 'active') fail('OLD_NOT_ACTIVE', `旧卡元数据当前为 ${prevOld.status}，不能再被取代`)
  if (prevNew.status !== 'active') fail('NEW_NOT_ACTIVE', `新卡元数据当前为 ${prevNew.status}，不能用来取代旧卡`)
  if (prevNew.supersededBy === oldCardId) fail('SUPERSEDE_CYCLE', '新卡已被旧卡取代，不能再反过来取代旧卡')
  if (prevNew.sourceKind === 'external') fail('EXTERNAL_NOT_FACT', '外部资料只作参考，不能入事实级去取代旧卡')
  if (prevNew.sourceLevel < prevOld.sourceLevel) {
    fail('LOW_TRUST', `低可信（${SOURCE_LABELS[prevNew.sourceKind]}）不能压高可信（${SOURCE_LABELS[prevOld.sourceKind]}）；拿不准请只标冲突候选`)
  }
  const effectiveFrom = prevNew.validFrom || at
  if (prevOld.validFrom && dateMs(effectiveFrom) < dateMs(prevOld.validFrom)) {
    fail('BAD_VALIDITY', '取代生效时间不能早于旧卡自身的 validFrom')
  }
  if (prevNew.validTo && dateMs(effectiveFrom) >= dateMs(prevNew.validTo)) {
    fail('BAD_VALIDITY', '新卡生效时间必须早于它自己的 validTo')
  }
  const oldEnd = prevOld.validTo && dateMs(prevOld.validTo) < dateMs(effectiveFrom) ? prevOld.validTo : effectiveFrom
  const oldNext = {
    ...prevOld, supersedes: [...prevOld.supersedes], conflictsWith: [...prevOld.conflictsWith],
    status: 'superseded', supersededBy: newCardId, validTo: oldEnd,
    revision: nextRevision(prevOld), updatedAt: at,
  }
  const newNext = {
    ...prevNew, conflictsWith: [...prevNew.conflictsWith],
    status: 'active', validFrom: effectiveFrom, supersedes: [...new Set([...prevNew.supersedes, oldCardId])],
    revision: nextRevision(prevNew), updatedAt: at,
  }
  appendSnapshot(root, oldCardId, oldNext, {
    op: 'supersede', at, actor: actorText, reason: reasonText, requestId: req,
    fromRevision: prevOld.revision, toRevision: oldNext.revision,
    changes: diffMeta(prevOld, oldNext), counterpartCardId: newCardId,
  })
  appendSnapshot(root, newCardId, newNext, {
    op: 'supersede', at, actor: actorText, reason: reasonText, requestId: req,
    fromRevision: prevNew.revision, toRevision: newNext.revision,
    changes: diffMeta(prevNew, newNext), counterpartCardId: oldCardId,
  })
  return { ok: true, replay: false, old: clone(oldNext), new: clone(newNext) }
}

export function archiveMemMeta(root, cardId, { now = new Date(), reason = '', requestId, actor = '助手' } = {}) {
  const at = nowIsoOf(now)
  const req = normRequestId(requestId)
  const cards = cardMap(root)
  const card = requireCard(cards, cardId)
  assertWritableMetaCard(card)
  const rows = readMemMetaRows(root)
  const replay = findRequest(rows, req, 'archive', [cardId])
  if (replay) return { ok: true, replay: true, cardId, record: clone(replay[replay.length - 1].meta) }
  const stored = foldMetaRows(rows)
  const prev = stored.get(cardId) || defaultLegacyMeta(card)
  if (prev.status !== 'active') fail('META_NOT_ACTIVE', `卡片元数据当前为 ${prev.status}，只能归档 active 状态`)
  if (prev.validFrom && dateMs(at) < dateMs(prev.validFrom)) fail('BAD_VALIDITY', '归档时间不能早于 validFrom')
  const end = prev.validTo && dateMs(prev.validTo) < dateMs(at) ? prev.validTo : at
  const next = { ...prev, supersedes: [...prev.supersedes], conflictsWith: [...prev.conflictsWith], status: 'archived', validTo: end, revision: nextRevision(prev), updatedAt: at }
  appendSnapshot(root, cardId, next, {
    op: 'archive', at, actor: normActor(actor), reason: normReason(reason), requestId: req,
    fromRevision: prev.revision, toRevision: next.revision, changes: diffMeta(prev, next),
  })
  return { ok: true, replay: false, cardId, record: clone(next), changes: diffMeta(prev, next) }
}

export function restoreMemMeta(root, cardId, { now = new Date(), reason = '', requestId, actor = '助手' } = {}) {
  const at = nowIsoOf(now)
  const req = normRequestId(requestId)
  const cards = cardMap(root)
  const card = requireCard(cards, cardId)
  assertWritableMetaCard(card)
  const rows = readMemMetaRows(root)
  const replay = findRequest(rows, req, 'restore', [cardId])
  if (replay) return { ok: true, replay: true, cardId, record: clone(replay[replay.length - 1].meta) }
  const prev = foldMetaRows(rows).get(cardId)
  if (!prev) fail('NO_META_RECORD', '这张卡还没有元数据记录，无需恢复')
  if (prev.status === 'active') fail('ALREADY_ACTIVE', '这张卡的元数据已经是 active')
  if (prev.status === 'superseded' || prev.supersededBy) {
    fail('CANNOT_RESTORE_SUPERSEDED', '已被取代的卡不能直接恢复；请先明确处理取代关系，避免两张卡同时冒充现行')
  }
  const next = { ...prev, supersedes: [...prev.supersedes], conflictsWith: [...prev.conflictsWith], status: 'active', validTo: null, revision: nextRevision(prev), updatedAt: at }
  appendSnapshot(root, cardId, next, {
    op: 'restore', at, actor: normActor(actor), reason: normReason(reason), requestId: req,
    fromRevision: prev.revision, toRevision: next.revision, changes: diffMeta(prev, next),
  })
  return { ok: true, replay: false, cardId, record: clone(next), changes: diffMeta(prev, next) }
}

export function markConflict(root, cardId, { withCardId = null, note = null, now = new Date(), reason = '', requestId, actor = '助手' } = {}) {
  const at = nowIsoOf(now)
  const req = normRequestId(requestId)
  const cards = cardMap(root)
  const card = requireCard(cards, cardId)
  assertWritableMetaCard(card)
  let withId = optionalText(withCardId, 'withCardId', 160)
  if (withId !== null) {
    if (withId === cardId) fail('SELF_CONFLICT', '不能把一张卡标成与自己冲突')
    const other = requireCard(cards, withId)
    assertWritableMetaCard(other)
  }
  const noteText = optionalText(note, 'conflictNote', 500)
  if (withId === null && noteText === null) fail('EMPTY_CONFLICT', '冲突留痕至少要有 withCardId 或 note')
  const rows = readMemMetaRows(root)
  const replay = findRequest(rows, req, 'conflict', [cardId])
  if (replay) return { ok: true, replay: true, cardId, record: clone(replay[replay.length - 1].meta) }
  const prev = foldMetaRows(rows).get(cardId) || defaultLegacyMeta(card)
  if (prev.status !== 'active') fail('META_NOT_ACTIVE', `卡片元数据当前为 ${prev.status}，只给 active 的卡标冲突待复核`)
  const next = {
    ...prev, supersedes: [...prev.supersedes],
    conflictsWith: withId ? [...new Set([...prev.conflictsWith, withId])] : [...prev.conflictsWith],
    conflictNote: noteText ?? prev.conflictNote ?? null,
    revision: nextRevision(prev), updatedAt: at,
  }
  appendSnapshot(root, cardId, next, {
    op: 'conflict', at, actor: normActor(actor), reason: normReason(reason),
    requestId: req, fromRevision: prev.revision, toRevision: next.revision, changes: diffMeta(prev, next),
  })
  return { ok: true, replay: false, cardId, record: clone(next), changes: diffMeta(prev, next) }
}

export function resolveConflict(root, cardId, { now = new Date(), requestId, actor = '助手' } = {}) {
  const at = nowIsoOf(now)
  const req = normRequestId(requestId)
  const cards = cardMap(root)
  const card = requireCard(cards, cardId)
  assertWritableMetaCard(card)
  const rows = readMemMetaRows(root)
  const replay = findRequest(rows, req, 'resolve-conflict', [cardId])
  if (replay) return { ok: true, replay: true, cardId, record: clone(replay[replay.length - 1].meta) }
  const prev = foldMetaRows(rows).get(cardId) || defaultLegacyMeta(card)
  const next = {
    ...prev, supersedes: [...prev.supersedes], conflictsWith: [], conflictNote: null,
    revision: nextRevision(prev), updatedAt: at,
  }
  appendSnapshot(root, cardId, next, {
    op: 'resolve-conflict', at, actor: normActor(actor), reason: '冲突复核完成，清掉待复核标记（不改状态与身份）',
    requestId: req, fromRevision: prev.revision, toRevision: next.revision, changes: diffMeta(prev, next),
  })
  return { ok: true, replay: false, cardId, record: clone(next), changes: diffMeta(prev, next) }
}

/* ------------------------------------------------ 读取与时间有效性 ---- */

export function getMemMeta(root, cardId) {
  const cards = cardMap(root)
  const card = requireCard(cards, cardId)
  const stored = foldMetaRows(readMemMetaRows(root))
  const hit = stored.get(cardId)
  return { card, meta: hit ? clone(hit) : defaultLegacyMeta(card), stored: !!hit }
}

export function listMemMeta(root) {
  const cards = cardMap(root)
  const rows = readMemMetaRows(root)
  const stored = foldMetaRows(rows)
  const items = []
  for (const card of cards.values()) {
    const hit = stored.get(card.id)
    items.push({ card, meta: hit ? clone(hit) : defaultLegacyMeta(card), stored: !!hit })
  }
  const orphanRecords = [...stored.keys()].filter((id) => !cards.has(id))
  return { items, ledgerRows: rows.length, orphanRecords }
}

export function wasEffectiveAt(meta, when) {
  const t = dateMs(nowIsoOf(when))
  const from = dateMs(meta?.validFrom)
  const to = dateMs(meta?.validTo)
  if (from !== null && t < from) return false
  if (to !== null && t >= to) return false
  if (meta?.status !== 'active' && to === null) return false
  return true
}

export function isCurrentAt(meta, when = new Date()) {
  return meta?.status === 'active' && wasEffectiveAt(meta, when)
}

// 历史查询用：返回在 when 当时有效的卡（旧卡若在 asOf 之后才被取代/归档，仍能查到）。
export function selectMemAt(items, when) {
  return items.filter((it) => wasEffectiveAt(it.meta || it, when))
}

export function publicMetaSummary(meta) {
  return {
    cardId: meta.cardId, status: meta.status,
    sourceKind: meta.sourceKind, sourceLabel: SOURCE_LABELS[meta.sourceKind] || meta.sourceKind,
    sourceLevel: meta.sourceLevel,
    validFrom: meta.validFrom, validTo: meta.validTo, appliesWhen: meta.appliesWhen,
    confidence: meta.confidence, supersedes: meta.supersedes, supersededBy: meta.supersededBy,
    conflictsWith: meta.conflictsWith, revision: meta.revision, updatedAt: meta.updatedAt,
  }
}

export function mintRequestId(prefix = 'mem1') {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`
}

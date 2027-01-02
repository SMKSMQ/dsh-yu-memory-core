// MODE-1 阶段1：双模式归属旁挂账本。
// 设计目标：
// - 只给既有卡片追加“归属哪一边”的旁挂记录，卡片正文、权重、关联、索引一律不改。
// - 账本只追加（modes/attribution.jsonl），按 cardId 取最后一条生效的 assign。
// - 每行带来源文件与原文 sha256 指纹；卡片后来变了会在体检报告里标 stale，不自动改账。
// - 整批可撤销（revoke_batch），也可清空全部生效归属（clear）；旧行都保留作审计。
// - 目前只做账本与体检，不接召回/提示/界面；阶段2 再统一读取本账本做过滤。

import { appendJsonl } from './boundary.js'
import { loadCards } from './retrieve.js'
import {
  MODE_LEDGER_PATH, MODE_LEDGER_VERSION, MODE_BUCKETS, MODE_BUCKET_LABELS, DRAFT_BUCKET_MAP,
  ModeLedgerError, fail, normalizeModeBucket, cardSha256, readModeLedgerRows, foldModeLedger,
} from './mode-attribution.js'
export {
  MODE_LEDGER_PATH, MODE_LEDGER_VERSION, MODE_BUCKETS, MODE_BUCKET_LABELS, DRAFT_BUCKET_MAP,
  ModeLedgerError, normalizeModeBucket, cardSha256, readModeLedgerRows, foldModeLedger,
} from './mode-attribution.js'

const normalizeTime = (v, label = '时间') => {
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v ?? Date.now())
  if (!Number.isFinite(d.getTime())) fail('BAD_TIME', `${label}不合法`)
  return d.toISOString()
}

const optionalText = (v, label, max) => {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') fail('BAD_FIELD', `${label}须为文本`)
  const s = v.trim()
  if (!s) return null
  if (s.length > max) fail('BAD_FIELD', `${label}过长（上限 ${max} 字）`)
  return s
}

const requiredText = (v, label, max) => {
  const s = optionalText(v, label, max)
  if (!s) fail('BAD_FIELD', `${label}不能为空`)
  return s
}

/* ------------------------------------------------ 体检 ---- */

export function modeLedgerReport(root) {
  const { cards, warnings } = loadCards(root)
  const cardById = new Map(cards.map((c) => [c.id, c]))
  const rows = readModeLedgerRows(root)
  const effective = foldModeLedger(rows)
  const counts = Object.fromEntries(MODE_BUCKETS.map((b) => [b, 0]))
  const idsByBucket = Object.fromEntries(MODE_BUCKETS.map((b) => [b, []]))
  const unknown = []
  const stale = []
  for (const [cardId, row] of effective) {
    const card = cardById.get(cardId)
    if (!card) { unknown.push(cardId); continue }
    counts[row.bucket] += 1
    idsByBucket[row.bucket].push(cardId)
    const nowHash = cardSha256(root, card)
    if (nowHash !== row.sourceSha256) {
      stale.push({ cardId, title: card.title, expected: row.sourceSha256, actual: nowHash })
    }
  }
  for (const b of MODE_BUCKETS) idsByBucket[b].sort()
  const missing = cards.filter((c) => !effective.has(c.id)).map((c) => c.id).sort()
  const batches = [...new Set(rows.filter((r) => r.op === 'assign').map((r) => r.batchId))]
  return {
    ok: true,
    ledgerPath: MODE_LEDGER_PATH,
    ledgerExists: rows.length > 0,
    ledgerRows: rows.length,
    activeCount: effective.size,
    bucketCounts: counts,
    totalCards: cards.length,
    missing,
    unknown,
    stale,
    batches,
    warnings,
    idsByBucket,
  }
}

/* ------------------------------------------------ 写入 ---- */

// 初次落账（或续写同一批）：只接受尚未有生效归属的卡；同桶同指纹的卡幂等跳过。
export function assignModeClassifications(root, items, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) fail('BAD_ITEMS', '要落账的归属清单不能为空')
  const at = normalizeTime(opts.now)
  const actor = optionalText(opts.actor, 'actor', 80) || '曦宝'
  const confirmedBy = optionalText(opts.confirmedBy, 'confirmedBy', 80) || '阿晟'
  const confirmationRef = optionalText(opts.confirmationRef, 'confirmationRef', 160) || null
  const reason = optionalText(opts.reason, 'reason', 1000) || '双模式记忆归属确认后落账；只写旁挂账本，不改卡片原文、权重与关联'
  const batchId = requiredText(opts.batchId, 'batchId', 120)
  const { cards, warnings } = loadCards(root)
  if (warnings.length) fail('CARDS_HAVE_WARNINGS', `读卡有警告，先处理再落账：${warnings.join('；')}`)
  const cardById = new Map(cards.map((c) => [c.id, c]))
  const rows = readModeLedgerRows(root)
  const effective = foldModeLedger(rows)
  const historyRevisions = new Map()
  for (const r of rows) {
    if (r.op === 'assign') {
      const prev = historyRevisions.get(r.cardId) || 0
      historyRevisions.set(r.cardId, Math.max(prev, Number.isInteger(r.revision) ? r.revision : 0))
    }
  }
  const seen = new Set()
  const normalized = []
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') fail('BAD_ITEM', '归属项须为对象')
    const cardId = requiredText(raw.cardId ?? raw.id, 'cardId', 200)
    if (seen.has(cardId)) fail('DUPLICATE_CARD', `归属清单里有一张卡出现多次：${cardId}`)
    seen.add(cardId)
    const card = cardById.get(cardId)
    if (!card) fail('CARD_NOT_FOUND', `找不到在役卡片：${cardId}`)
    normalized.push({
      cardId,
      card,
      bucket: normalizeModeBucket(raw.bucket),
      draftNo: Number.isInteger(raw.draftNo ?? raw.no) ? (raw.draftNo ?? raw.no) : null,
      draftConfidence: optionalText(raw.draftConfidence ?? raw.confidence, 'draftConfidence', 40),
      draftReason: optionalText(raw.draftReason ?? raw.reason, 'draftReason', 300),
      draftNote: optionalText(raw.draftNote ?? raw.note, 'draftNote', 500),
    })
  }
  if (opts.requireAllCards) {
    const missing = cards.filter((c) => !seen.has(c.id)).map((c) => c.id)
    if (missing.length) fail('COVERAGE_MISMATCH', `归属清单没有覆盖全部在役卡片，缺 ${missing.length} 张，例如：${missing.slice(0, 3).join('、')}`)
  }

  const toAppend = []
  const skipped = []
  for (const item of normalized) {
    const prev = effective.get(item.cardId)
    if (prev) {
      const same = prev.bucket === item.bucket
        && prev.sourcePath === item.card.file
        && prev.sourceSha256 === cardSha256(root, item.card)
      if (same) { skipped.push(item.cardId); continue }
      fail('ALREADY_ASSIGNED', `卡片已有不同的生效归属，拒绝覆盖：${item.cardId}`)
    }
    const sourceSha256 = cardSha256(root, item.card)
    const revision = (historyRevisions.get(item.cardId) || 0) + 1
    historyRevisions.set(item.cardId, revision)
    toAppend.push({
      version: MODE_LEDGER_VERSION,
      op: 'assign',
      batchId,
      at,
      actor,
      confirmedBy,
      confirmationRef,
      reason,
      cardId: item.cardId,
      cardKind: item.card.kind,
      title: item.card.title,
      bucket: item.bucket,
      status: 'confirmed',
      sourcePath: item.card.file,
      sourceSha256,
      revision,
      classification: {
        draftNo: item.draftNo,
        draftConfidence: item.draftConfidence,
        draftReason: item.draftReason,
        draftNote: item.draftNote,
      },
    })
  }
  for (const row of toAppend) appendJsonl(root, MODE_LEDGER_PATH, row)
  const after = modeLedgerReport(root)
  return {
    ok: true,
    batchId,
    appended: toAppend.length,
    skipped: skipped.length,
    totals: { cards: after.totalCards, assigned: after.activeCount, ...after.bucketCounts },
    ledgerRows: after.ledgerRows,
  }
}

export function revokeModeBatch(root, batchId, opts = {}) {
  const id = requiredText(batchId, 'batchId', 120)
  const rows = readModeLedgerRows(root)
  const hasBatch = rows.some((r) => r.op === 'assign' && r.batchId === id)
  if (!hasBatch) fail('BATCH_NOT_FOUND', `账本里没有这一批：${id}`)
  const at = normalizeTime(opts.now)
  const rec = {
    version: MODE_LEDGER_VERSION,
    op: 'revoke_batch',
    batchId: id,
    at,
    actor: optionalText(opts.actor, 'actor', 80) || '曦宝',
    reason: optionalText(opts.reason, 'reason', 1000) || '撤销这批模式归属；旧 assign 行保留作审计',
  }
  appendJsonl(root, MODE_LEDGER_PATH, rec)
  return { ok: true, revokedBatch: id, ...modeLedgerReport(root) }
}

export function clearModeLedger(root, opts = {}) {
  const rows = readModeLedgerRows(root)
  if (!rows.some((r) => r.op === 'assign')) {
    return { ok: true, cleared: false, ...modeLedgerReport(root) }
  }
  const rec = {
    version: MODE_LEDGER_VERSION,
    op: 'clear',
    at: normalizeTime(opts.now),
    actor: optionalText(opts.actor, 'actor', 80) || '曦宝',
    reason: optionalText(opts.reason, 'reason', 1000) || '清空全部生效的模式归属；旧行保留作审计',
  }
  appendJsonl(root, MODE_LEDGER_PATH, rec)
  return { ok: true, cleared: true, ...modeLedgerReport(root) }
}

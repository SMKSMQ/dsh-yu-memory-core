// MODE-2：模式归属的原语读取层（不含卡片加载，供检索层/模式层安全复用）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import { resolveInRoot, readText } from './boundary.js'

export const MODE_LEDGER_PATH = 'modes/attribution.jsonl'
export const MODE_LEDGER_VERSION = 1
export const MODE_BUCKETS = Object.freeze(['companion', 'work', 'shared'])
export const MODE_BUCKET_LABELS = Object.freeze({
  companion: '陪伴',
  work: '工作',
  shared: '共享（双挂）',
})
export const DRAFT_BUCKET_MAP = Object.freeze({
  P: 'companion',
  W: 'work',
  S: 'shared',
})

export class ModeLedgerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ModeLedgerError'
    this.code = code
  }
}
export const fail = (code, message) => { throw new ModeLedgerError(code, message) }
const clone = (v) => JSON.parse(JSON.stringify(v))

export function normalizeModeBucket(v) {
  const s = String(v ?? '').trim()
  if (MODE_BUCKETS.includes(s)) return s
  if (DRAFT_BUCKET_MAP[s]) return DRAFT_BUCKET_MAP[s]
  fail('BAD_BUCKET', `归属只能是 companion / work / shared（或草案代号 P / W / S），收到：${s || '空'}`)
}

export function cardSha256(root, card) {
  const rel = card && card.file
  if (!rel) fail('BAD_CARD_FILE', `卡片 ${card?.id || '?'} 缺少来源文件路径`)
  const abs = resolveInRoot(root, rel)
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
}

export function readModeLedgerRows(root) {
  const text = readText(root, MODE_LEDGER_PATH)
  if (text === null) return []
  const rows = []
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim()
    if (!t) return
    let obj
    try {
      obj = JSON.parse(t)
    } catch {
      fail('LEDGER_CORRUPT', `模式归属账第 ${i + 1} 行不是合法 JSON`)
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('LEDGER_CORRUPT', `模式归属账第 ${i + 1} 行不是对象`)
    if (obj.version !== MODE_LEDGER_VERSION) fail('LEDGER_CORRUPT', `模式归属账第 ${i + 1} 行 version 不对：${obj.version}`)
    if (!['assign', 'revoke_batch', 'clear'].includes(obj.op)) fail('LEDGER_CORRUPT', `模式归属账第 ${i + 1} 行 op 不认识：${obj.op}`)
    if (obj.op === 'assign') {
      if (typeof obj.cardId !== 'string' || !obj.cardId || !obj.batchId) fail('LEDGER_CORRUPT', `模式归属账第 ${i + 1} 行缺少 cardId/batchId`)
      normalizeModeBucket(obj.bucket)
    }
    if (obj.op === 'revoke_batch' && !obj.batchId) fail('LEDGER_CORRUPT', `模式归属账第 ${i + 1} 行 revoke_batch 缺少 batchId`)
    rows.push(obj)
  })
  return rows
}

// 折叠出生效归属：assign 生效；revoke_batch 撤掉该批全部生效项；clear 清空当时全部生效项。
export function foldModeLedger(rows) {
  const effective = new Map()
  const revokedBatches = new Set()
  for (const r of rows) {
    if (r.op === 'assign') {
      if (revokedBatches.has(r.batchId)) continue
      effective.set(r.cardId, clone(r))
    } else if (r.op === 'revoke_batch') {
      revokedBatches.add(r.batchId)
      for (const [cardId, row] of effective) {
        if (row.batchId === r.batchId) effective.delete(cardId)
      }
    } else if (r.op === 'clear') {
      effective.clear()
    }
  }
  return effective
}

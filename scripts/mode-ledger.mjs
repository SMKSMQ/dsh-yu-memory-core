// 双模式归属旁挂账本（阶段1）命令行。
// 用法：
//   node scripts/mode-ledger.mjs report --root <数据根>
//   node scripts/mode-ledger.mjs apply --root <数据根> --draft <分类草案.json> --batch-id <批次id>
//        [--confirmed-by 阿晟] [--confirmed-ref m00648] [--require-all]
//   node scripts/mode-ledger.mjs revoke-batch --root <数据根> --batch-id <批次id> [--reason ..]
//   node scripts/mode-ledger.mjs clear --root <数据根> [--reason ..]
// 只写 modes/attribution.jsonl；不修改卡片原文、权重、索引或任何其它账本。
import fs from 'node:fs'
import {
  assignModeClassifications, clearModeLedger, modeLedgerReport, revokeModeBatch,
} from '../lib/mode-ledger.js'

function parseArgs(argv) {
  const [cmd, ...rest] = argv
  const opts = { _: [] }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!a.startsWith('--')) { opts._.push(a); continue }
    const key = a.slice(2)
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) {
      opts[key] = true
    } else {
      opts[key] = next
      i++
    }
  }
  return { cmd, opts }
}

function need(v, name) {
  if (!v || v === true) throw new Error(`缺少参数 --${name}`)
  return v
}

try {
  const { cmd, opts } = parseArgs(process.argv.slice(2))
  const root = need(opts.root, 'root')
  if (cmd === 'report') {
    console.log(JSON.stringify(modeLedgerReport(root), null, 2))
  } else if (cmd === 'apply') {
    const draftPath = need(opts.draft, 'draft')
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'))
    if (!draft || !Array.isArray(draft.cards)) throw new Error('分类草案缺少 cards 数组')
    const items = draft.cards.map((c) => ({
      id: c.id,
      bucket: c.bucket,
      draftNo: c.no,
      draftConfidence: c.confidence,
      draftReason: c.reason,
      draftNote: c.note,
    }))
    const res = assignModeClassifications(root, items, {
      batchId: need(opts['batch-id'], 'batch-id'),
      confirmedBy: opts['confirmed-by'] || '阿晟',
      confirmationRef: opts['confirmed-ref'] || null,
      actor: opts.actor || '曦宝',
      reason: opts.reason || '阿晟已确认双模式记忆分类草案（全部 291 张，含边界卡建议）；只落旁挂归属，不改原文、权重与关联',
      requireAllCards: opts['require-all'] === true,
    })
    console.log(JSON.stringify(res, null, 2))
  } else if (cmd === 'revoke-batch') {
    const res = revokeModeBatch(root, need(opts['batch-id'], 'batch-id'), {
      actor: opts.actor, reason: opts.reason,
    })
    console.log(JSON.stringify({
      ok: res.ok, revokedBatch: res.revokedBatch, ledgerRows: res.ledgerRows,
      activeCount: res.activeCount, bucketCounts: res.bucketCounts, missingCount: res.missing.length,
    }, null, 2))
  } else if (cmd === 'clear') {
    const res = clearModeLedger(root, { actor: opts.actor, reason: opts.reason })
    console.log(JSON.stringify({
      ok: res.ok, cleared: res.cleared, ledgerRows: res.ledgerRows,
      activeCount: res.activeCount, bucketCounts: res.bucketCounts, missingCount: res.missing.length,
    }, null, 2))
  } else {
    throw new Error('用法：report | apply | revoke-batch | clear（带 --root）')
  }
} catch (e) {
  console.error('ERROR:', e.code ? `[${e.code}] ` : '', e.message)
  process.exit(1)
}

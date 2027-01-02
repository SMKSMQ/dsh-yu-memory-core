#!/usr/bin/env node
// MEM-1 最小元数据迁移（旁挂只增账本 meta/cards.jsonl）。
// 默认只读演练（dry-run），不写任何文件；加 --apply 才写入，且可重复跑（幂等）。
// 本轮只在临时库/副本演练：对默认数据根（~/yu-memory）--apply 直接拒绝，防止误写真库。
// 用法：
//   node scripts/mem1_migrate.mjs --root <临时库路径>
//   node scripts/mem1_migrate.mjs --root <临时库路径> --apply
//   node scripts/mem1_migrate.mjs --root <临时库路径> --apply --json
import path from 'node:path'
import os from 'node:os'
import { bootstrapMemMeta, MEM_META_PATH } from '../lib/mem-meta.js'

const REAL_ROOT = path.resolve(process.env.YU_MEMORY_ROOT || path.join(os.homedir(), 'yu-memory'))
const args = process.argv.slice(2)
let root = null
let apply = false
let json = false
let allowRealRoot = false
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--root' && args[i + 1]) root = args[++i]
  else if (a === '--apply') apply = true
  else if (a === '--json') json = true
  else if (a === '--allow-real-root') allowRealRoot = true
  else if (a === '--help' || a === '-h') {
    console.log('用法：node scripts/mem1_migrate.mjs --root <临时库路径> [--apply] [--json]')
    console.log('默认只读演练；--apply 写入 meta/cards.jsonl（仅新增），可重复跑。')
    console.log('本轮 MEM-1 只做临时库演练，--apply 对默认数据根默认拒绝。')
    process.exit(0)
  } else {
    console.error(`未知参数：${a}（--help 看用法）`)
    process.exit(2)
  }
}
if (!root) {
  console.error('必须显式指定 --root <临时库路径>；本轮不默认指向真库。')
  process.exit(2)
}
const abs = path.resolve(root)
if (apply && !allowRealRoot && abs.toLowerCase() === REAL_ROOT.toLowerCase()) {
  console.error(`拒绝：${abs} 是真实记忆库。本轮 MEM-1 只在临时库/副本演练；真库迁移须单独确认。`)
  process.exit(3)
}

const result = bootstrapMemMeta(abs, { apply })
result.root = abs
result.applied = apply
if (json) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(`MEM-1 元数据迁移 ${apply ? '已执行（--apply）' : '演练（dry-run，未写任何文件）'}`)
  console.log(`  数据根：${abs}`)
  console.log(`  在役卡片：${result.totalActive} 张（其中豁免只读跳过 ${result.exemptSkipped} 张）`)
  console.log(`  已有元数据：${result.alreadyPresent} 张`)
  console.log(`  ${apply ? '本次写入' : '将要写入'}：${apply ? result.created : result.toCreate} 张 → ${MEM_META_PATH}（只追加）`)
  console.log(`  账本行数：${result.ledgerRowsBefore} → ${result.storedAfter}`)
  if (!apply) console.log('  确认无误后再加 --apply；写入不改卡片原文、权重或 frontmatter。')
}

#!/usr/bin/env node
// 看 REF-1 证据/拒答影子汇总（只读）。用法：
//   node scripts/evidence_shadow_report.mjs --root ~/yu-memory --days 7
//   node scripts/evidence_shadow_report.mjs --root ~/yu-memory --days 7 --json
import path from 'node:path'
import os from 'node:os'
import path from 'node:path'
import os from 'node:os'
import { formatEvidenceShadowReport, summarizeEvidenceShadow } from '../lib/evidence-shadow.js'

const args = process.argv.slice(2)
let root = process.env.YU_MEMORY_ROOT || path.join(os.homedir(), 'yu-memory')
let days = 7
let json = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root' && args[i + 1]) root = args[++i]
  else if (args[i] === '--days' && args[i + 1]) days = Number(args[++i])
  else if (args[i] === '--json') json = true
  else if (args[i] === '--help' || args[i] === '-h') {
    console.log('用法：node scripts/evidence_shadow_report.mjs --root <data-root> --days 7 [--json]')
    process.exit(0)
  }
}
const summary = summarizeEvidenceShadow(root, { days: Number.isFinite(days) ? days : 7 })
console.log(json ? JSON.stringify(summary, null, 2) : formatEvidenceShadowReport(summary))

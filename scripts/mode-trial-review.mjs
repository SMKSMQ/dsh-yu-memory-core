#!/usr/bin/env node
// 看双模式试用观察（只读）。用法：
//   node scripts/mode-trial-review.mjs --root <data-root> [--mode companion|work|all] [--days 14 | --since <YYYY-MM-DD>] [--json]
import path from 'node:path'
import os from 'node:os'
import { buildModeTrialReview, formatModeTrialReport } from '../lib/mode-trial.js'

const args = process.argv.slice(2)
let root = process.env.YU_MEMORY_ROOT || path.join(os.homedir(), 'yu-memory')
let modeArg = 'all'
let days = null
let since = null
let json = false
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--root' && args[i + 1]) root = args[++i]
  else if (a === '--mode' && args[i + 1]) modeArg = args[++i]
  else if (a === '--days' && args[i + 1]) days = Number(args[++i])
  else if (a === '--since' && args[i + 1]) since = args[++i]
  else if (a === '--json') json = true
  else if (a === '--help' || a === '-h') {
    console.log('用法：node scripts/mode-trial-review.mjs --root <data-root> [--mode companion|work|all] [--days 14 | --since <YYYY-MM-DD>] [--json]')
    process.exit(0)
  }
}
const modes = modeArg === 'all' ? ['companion', 'work'] : modeArg.split(',').map((x) => x.trim()).filter(Boolean)
let sinceArg = since
if (sinceArg === null && Number.isFinite(days) && days > 0) {
  const d = new Date(Date.now() - days * 86400000)
  sinceArg = d.toISOString()
}
try {
  const review = buildModeTrialReview(root, { since: sinceArg, modes })
  console.log(json ? JSON.stringify(review, null, 2) : formatModeTrialReport(review))
} catch (e) {
  console.error('ERROR:', e && e.message ? e.message : String(e))
  process.exit(1)
}

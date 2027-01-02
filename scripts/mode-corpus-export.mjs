// 按模式标签导出干净语料（只读账本，写导出目录）。
// 用法：node scripts/mode-corpus-export.mjs --root <数据根> [--mode companion|work|all] [--out 相对目录]
// 默认只导陪伴侧（companion）；未标 mode 的历史事件一律不导出。
import { exportModeCorpus, formatModeCorpusReport } from '../lib/mode-corpus.js'

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) opts[key] = true
    else { opts[key] = next; i++ }
  }
  return opts
}

try {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.root || opts.root === true) throw new Error('缺少参数 --root')
  const modeArg = opts.mode === undefined || opts.mode === true ? 'companion' : String(opts.mode)
  const modes = modeArg === 'all' ? ['companion', 'work'] : modeArg.split(',').map((x) => x.trim()).filter(Boolean)
  const out = opts.out === undefined || opts.out === true ? null : String(opts.out)
  const res = exportModeCorpus(opts.root, { modes, out })
  console.log(formatModeCorpusReport(res))
  console.log(JSON.stringify(res.manifest, null, 2))
} catch (e) {
  console.error('ERROR:', e.message)
  process.exit(1)
}

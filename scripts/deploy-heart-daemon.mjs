// 把独立小心脏（守护进程 + 它用到的最小库）部署到数据根的 runtime/heart/。
// 只写 runtime/，绝不碰 heart/config.json、state.json、whispers.jsonl 等真实心账。
// 用法：node scripts/deploy-heart-daemon.mjs [--root D:\yu-memory-beta]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertAllowedRoot } from '../lib/boundary.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const ri = args.indexOf('--root')
const root = assertAllowedRoot(ri >= 0 ? args[ri + 1] : (process.env.YU_MEMORY_ROOT || 'D:\\yu-memory-beta'))
const target = path.join(root, 'runtime', 'heart')
const files = [
  ['daemon/heartd.mjs', 'daemon/heartd.mjs'],
  ['lib/heart-daemon.js', 'lib/heart-daemon.js'],
  ['lib/heart-docket.js', 'lib/heart-docket.js'],
  ['lib/heart.js', 'lib/heart.js'],
  ['lib/boundary.js', 'lib/boundary.js'],
  ['lib/pending.js', 'lib/pending.js'],
  ['lib/capture.js', 'lib/capture.js'],
  ['lib/contract.js', 'lib/contract.js'],
]
const VERSION = '0.1.0'

fs.mkdirSync(path.join(target, 'daemon'), { recursive: true })
fs.mkdirSync(path.join(target, 'lib'), { recursive: true })
for (const [srcRel, dstRel] of files) {
  const src = path.join(repo, srcRel)
  const dst = path.join(target, dstRel)
  fs.copyFileSync(src, dst)
}
fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({
  name: 'yu-heartd-runtime', private: true, type: 'module', version: VERSION,
  note: '独立小心脏运行件（从 D 盘工坊打包来的；改源码请改工坊再重新部署）',
}, null, 2) + '\n', 'utf8')
fs.writeFileSync(path.join(target, 'deploy.json'), JSON.stringify({
  version: VERSION, deployedAt: new Date().toISOString(), source: repo, files: files.map((x) => x[1]),
}, null, 2) + '\n', 'utf8')
console.log(JSON.stringify({ ok: true, version: VERSION, root, target, files: files.length }, null, 2))

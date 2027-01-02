// 初始化当前记忆库（默认 ~/yu-memory），只建缺失目录/文件，不覆盖、不碰数据根之外。
// 用法：node scripts/init-store.mjs [root]
import path from 'node:path'
import os from 'node:os'
import path from 'node:path'
import os from 'node:os'
import { ensureRoot } from '../lib/boundary.js'

const root = process.argv[2] || path.join(os.homedir(), 'yu-memory')
try {
  const { root: abs, manifest: mf } = ensureRoot(root)
  console.log('ok', abs, JSON.stringify(mf))
} catch (e) {
  console.error('ERROR:', e.message)
  process.exit(1)
}

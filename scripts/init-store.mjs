// 初始化当前记忆库（默认 D:\yu-memory-beta），只建缺失目录/文件，不覆盖、不碰数据根之外。
// 用法：node scripts/init-store.mjs [root]
import { ensureRoot } from '../lib/boundary.js'

const root = process.argv[2] || 'D:\\yu-memory-beta'
try {
  const { root: abs, manifest: mf } = ensureRoot(root)
  console.log('ok', abs, JSON.stringify(mf))
} catch (e) {
  console.error('ERROR:', e.message)
  process.exit(1)
}

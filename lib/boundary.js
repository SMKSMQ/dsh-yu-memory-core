// 边界守卫（Step 1.3）：
// - 只允许在配置的数据根（默认 D:\yu-memory-beta）里读写；
// - 程序安装目录、DSH 用户目录一律只读禁区；记忆读写仅限当前数据根；
// - 不提供删除/改名/覆盖写：追加用 append*，新文件用 writeNewFile(flag: 'wx')。

import fs from 'node:fs'
import path from 'node:path'
import { PATHS, REQUIRED_DIRS, SCHEMA_VERSION } from './contract.js'

// 禁止作为数据根、也禁止写入的目录（命中任意一个或其子路径都拒绝）。
// 不写死任何开发机路径：都从当前运行环境推导，换台机器/换用户名也成立。
function programDirs() {
  const out = []
  const install = process.env.DSH_INSTALL_DIR
  if (install) {
    const start = path.resolve(install)
    out.push(start)
    // 打包后的安装目录一般是 <程序目录>/resources/app.asar/...；
    // 把 <程序目录> 整个也列为禁区，而不是只守住其中某一层。
    let cur = start
    for (let i = 0; i < 10; i++) {
      const base = path.basename(cur).toLowerCase()
      if (base === 'resources' || fs.existsSync(path.join(cur, 'app.asar'))) {
        out.push(path.dirname(cur))
        break
      }
      const up = path.dirname(cur)
      if (up === cur) break
      cur = up
    }
  }
  // Electron 桌面宿主下 execPath 就是程序本体；开发环境跑测试时可能是 node.exe，不计入。
  if (process.versions.electron) out.push(path.dirname(process.execPath))
  return out
}
const __forbidden = [
  ...programDirs(),
  process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh') : null,
  process.env.HOME ? path.join(process.env.HOME, '.dsh') : null,
  process.env.APPDATA ? path.join(process.env.APPDATA, 'DeepSeek Harness') : null,
]
export const FORBIDDEN_ROOTS = Object.freeze([...new Set(__forbidden.filter(Boolean).map((p) => path.resolve(p)))])

function norm(p) {
  return path.resolve(String(p))
}

function lowerClean(p) {
  let s = norm(p).toLowerCase()
  while (s.length > 3 && (s.endsWith('\\') || s.endsWith('/'))) s = s.slice(0, -1)
  return s
}

export function isSameOrInside(child, parent) {
  const rel = path.relative(lowerClean(parent), lowerClean(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function isForbiddenTarget(target) {
  const abs = norm(target)
  return FORBIDDEN_ROOTS.some((f) => isSameOrInside(abs, f))
}

export function assertAllowedRoot(root) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('数据根必须是非空路径')
  const abs = norm(root)
  if (abs.length <= 3) {
    // 拒绝直接把盘符根（如 E:\）当数据根
    if (/^[A-Za-z]:\\?$/.test(abs)) throw new Error(`数据根不能是盘符根：${abs}`)
  }
  if (isForbiddenTarget(abs)) {
    throw new Error(`边界禁止：${abs} 在只读禁区内（程序目录 / DSH 用户目录不能写入）`)
  }
  return abs
}

// 把相对路径解析到数据根内；拒绝绝对路径、盘符、.. 越界
export function resolveInRoot(root, rel) {
  const base = assertAllowedRoot(root)
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('相对路径不能为空')
  if (rel.includes('\0')) throw new Error('路径含非法字符')
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('\\\\') || rel.startsWith('//')) {
    throw new Error(`只接受数据根内的相对路径：${rel}`)
  }
  const abs = path.resolve(base, rel)
  if (!isSameOrInside(abs, base) || lowerClean(abs) === lowerClean(base)) {
    throw new Error(`路径越出数据根：${rel}`)
  }
  return abs
}

function readManifestFile(abs) {
  return JSON.parse(fs.readFileSync(abs, 'utf8'))
}

// 初始化新库：建根目录、manifest.json、各约定子目录；只创建缺失项，不覆盖已有文件
export function ensureRoot(root) {
  const abs = assertAllowedRoot(root)
  fs.mkdirSync(abs, { recursive: true })
  const manifestAbs = resolveInRoot(abs, PATHS.manifest)
  let manifest
  if (fs.existsSync(manifestAbs)) {
    manifest = readManifestFile(manifestAbs)
    if (manifest.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`数据根 schemaVersion=${manifest.schemaVersion} 与插件约定 ${SCHEMA_VERSION} 不一致：${abs}`)
    }
  } else {
    manifest = {
      name: 'yu-memory',
      schemaVersion: SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      note: '独立的个人长期记忆库；记忆读写仅限本数据根。',
    }
    fs.writeFileSync(manifestAbs, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
  }
  for (const dir of REQUIRED_DIRS) {
    fs.mkdirSync(resolveInRoot(abs, dir), { recursive: true })
  }
  return { root: abs, manifest }
}

export function manifest(root) {
  const abs = assertAllowedRoot(root)
  return readManifestFile(resolveInRoot(abs, PATHS.manifest))
}

// 追加一行 JSONL（只增不删）
export function appendJsonl(root, rel, obj) {
  const abs = resolveInRoot(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.appendFileSync(abs, JSON.stringify(obj) + '\n', 'utf8')
  return abs
}

// 追加文本（只增不删）
export function appendText(root, rel, text) {
  const abs = resolveInRoot(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.appendFileSync(abs, String(text), 'utf8')
  return abs
}

// 新建文件：已存在则报错（不覆盖、不改旧卡）；修正走 supersedes 新建
export function writeNewFile(root, rel, text) {
  const abs = resolveInRoot(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, String(text), { encoding: 'utf8', flag: 'wx' })
  return abs
}

export function readText(root, rel) {
  const abs = resolveInRoot(root, rel)
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null
}

export function readJson(root, rel, fallback = null) {
  const text = readText(root, rel)
  if (text === null) return fallback
  return JSON.parse(text)
}

// 读整份 JSONL；不存在返回 []，坏行跳过并保留警告
export function readJsonl(root, rel) {
  const text = readText(root, rel)
  if (text === null) return []
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      rows.push(JSON.parse(t))
    } catch {
      // 忽略坏行，读取方应自行报告
    }
  }
  return rows
}

// JSONL 按 id 折叠：同一 id 取最后一条（用于候选状态、挂念账 open→closed）
export function foldById(rows) {
  const map = new Map()
  for (const r of rows) {
    if (r && typeof r.id === 'string') map.set(r.id, r)
  }
  return map
}

// 写整份 JSON（用于 usage.json / index/*.json 这类派生账本；通过临时文件+改名原子替换）
// 注意：此函数只允许数据根内相对路径
export function writeJsonAtomic(root, rel, obj) {
  const abs = resolveInRoot(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const tmp = abs + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, abs)
  return abs
}

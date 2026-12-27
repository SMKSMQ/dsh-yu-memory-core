// 常驻心跳 · 守护进程与 DSH 窗口之间的落盘信箱（最小可靠版）
// 守护进程是 outbox.json 的唯一写者；DSH 插件只读 outbox、写 receipts（结果）与 claims（领取凭据）。
// 文件全部在数据根 heart/ 内；不依赖任何应用内存，进程重启/窗口关闭都不丢。
import fs from 'node:fs'
import path from 'node:path'
import { readJson, writeJsonAtomic, resolveInRoot } from './boundary.js'

export const DOCKET = Object.freeze({
  outbox: 'heart/outbox.json',
  receiptsDir: 'heart/receipts',
  claimsDir: 'heart/claims',
})

export function safeDocketId(id) {
  return String(id ?? '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 120)
}

export function emptyOutbox() {
  return { version: 1, updatedAt: null, requests: [] }
}

export function loadOutbox(root) {
  let doc = null
  try { doc = readJson(root, DOCKET.outbox, null) } catch { doc = null }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.requests)) return emptyOutbox()
  return {
    version: 1,
    updatedAt: doc.updatedAt || null,
    requests: doc.requests.filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && typeof r.kind === 'string'),
  }
}

export function saveOutbox(root, doc, { now = new Date() } = {}) {
  const clean = {
    version: 1,
    updatedAt: now instanceof Date ? now.toISOString() : String(now),
    requests: Array.isArray(doc && doc.requests) ? doc.requests : [],
  }
  writeJsonAtomic(root, DOCKET.outbox, clean)
  return clean
}

function itemAbs(root, dir, id) {
  const sid = safeDocketId(id)
  if (!sid) throw new Error('docket id 为空或不合法')
  return resolveInRoot(root, `${dir}/${sid}.json`)
}

export function readReceipt(root, id) {
  try {
    const abs = itemAbs(root, DOCKET.receiptsDir, id)
    return fs.existsSync(abs) ? JSON.parse(fs.readFileSync(abs, 'utf8')) : null
  } catch { return null }
}

export function writeReceipt(root, id, data) {
  const sid = safeDocketId(id)
  return writeJsonAtomic(root, `${DOCKET.receiptsDir}/${sid}.json`, { ...(data || {}), id, recordedAt: new Date().toISOString() })
}

export function hasClaim(root, id) {
  try { return fs.existsSync(itemAbs(root, DOCKET.claimsDir, id)) } catch { return false }
}

// 原子领取（只新建、不覆盖）：同一请求只有一个窗口能拿到投递权，崩溃后也不重发。
export function writeClaim(root, id, info = {}) {
  const abs = itemAbs(root, DOCKET.claimsDir, id)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  try {
    fs.writeFileSync(abs, JSON.stringify({ id: safeDocketId(id), ...info }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
    return true
  } catch (e) {
    if (e && e.code === 'EEXIST') return false
    throw e
  }
}

export function hasReceiptOrClaim(root, id) {
  return Boolean(readReceipt(root, id)) || hasClaim(root, id)
}

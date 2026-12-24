// 自动化与包装 · 整合层（Step 7.1）：
// 工具与钩子：插件加载/重载时自动跑启动钩子（重建索引+权重账本；可选当天首次自动备份）。
// 只动派生索引/副本，不删不改卡片原文，不碰数据根之外。

import fs from 'node:fs'
import path from 'node:path'
import { PATHS } from './contract.js'
import { resolveInRoot } from './boundary.js'
import { rebuildIndex, buildWeightLedger, backupStore } from './maintain.js'

function pad(n) { return String(n).padStart(2, '0') }
function dayCompact(now) {
  const d = now instanceof Date ? now : new Date(now)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

// 判断 backups/ 下是否已有本地日期为 now 当天的备份
export function hasBackupOnDay(root, now = new Date()) {
  const dir = resolveInRoot(root, PATHS.backupsDir)
  if (!fs.existsSync(dir)) return false
  const prefix = `backup-${dayCompact(now)}-`
  return fs.readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory() && e.name.startsWith(prefix))
}

// 启动钩子：cfg.autoIndex（默认 true）/ cfg.autoBackupOnStart（默认 false）
// 返回 { ok, index, weights, backup, errors }；单个钩子失败不阻断插件加载
export function runStartupHooks(root, cfg = {}, { now = new Date() } = {}) {
  const out = { ok: true, at: now.toISOString(), index: null, weights: null, backup: null, errors: [] }
  const run = (fn) => {
    try { return fn() } catch (e) { out.errors.push(e.message); out.ok = false; return null }
  }
  if (cfg.autoIndex !== false) {
    const idx = run(() => rebuildIndex(root, { now }))
    if (idx) out.index = { cardCount: idx.cardCount, clusterCount: idx.clusterCount, cueCount: idx.cueCount }
    const w = run(() => buildWeightLedger(root, { now, cfg }))
    if (w) out.weights = { active: w.doc.summary.active, exempt: w.doc.summary.exempt, sinking: w.doc.summary.sinking }
  }
  if (cfg.autoBackupOnStart === true) {
    if (hasBackupOnDay(root, now)) {
      out.backup = { skipped: true, reason: '当天已有备份' }
    } else {
      const r = run(() => backupStore(root, { now, label: 'auto' }))
      if (r) out.backup = { skipped: false, dir: r.dir, files: r.files, bytes: r.bytes }
    }
  }
  return out
}

export function formatStartupInfo(info) {
  if (!info) return '启动钩子：尚未运行'
  const bits = []
  if (info.index) bits.push(`索引 ${info.index.clusterCount} 簇/${info.index.cueCount} 线索`)
  if (info.weights) bits.push(`账本 长期卡 ${info.weights.active}｜豁免 ${info.weights.exempt}｜沉底 ${info.weights.sinking}`)
  if (info.backup) bits.push(info.backup.skipped ? `自动备份跳过（${info.backup.reason}）` : `自动备份 ${info.backup.dir}（${info.backup.files} 文件）`)
  const tail = info.errors.length ? `；错误：${info.errors.join('；')}` : ''
  return `启动钩子（${info.at}）：${bits.length ? bits.join('；') : '无自动项'}${tail}`
}

// 长期存放与维护 · 存储层（Step 6）：
// 6.1 卡片库 cardLibrarySummary —— 锚点 + 知识（只读 active 卡，对齐旧格式的 frontmatter）
// 6.2 权重账本 buildWeightLedger —— 用到计数、上次使用时间、综合分（第一 + 第二 + 衰减），少用的沉底；派生写入 usage/weights.json
// 6.3 衰减规则 —— 在 contract.decayWeight（每 7 天没用 -0.1，封顶 -0.4，豁免为 0），账本/召回都套用
// 6.4 豁免名单 listExemptions —— 承诺、雷点、weight 5、身份类（名字/称呼/关系/自我认知）
// 6.5 索引与备份 rebuildIndex / backupStore —— clusters.json + cues.json；备份文件夹只增、不覆盖、不删旧备份
// 只对数据根内操作：卡片原文不改不删，权重账本/索引是派生文件可原子重算。

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  PATHS, SCHEMA_VERSION, DEFAULT_CONFIG, compositeScore, exemptReason,
} from './contract.js'
import {
  assertAllowedRoot, readText, writeNewFile, writeJsonAtomic, isSameOrInside,
} from './boundary.js'
import { loadCards, loadUsage } from './retrieve.js'
import { toLocalIso } from './capture.js'

function pad(n) { return String(n).padStart(2, '0') }

function localStamp(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function isoOf(now = new Date()) {
  return toLocalIso(now)
}

/* ------------------------------------------------ 6.1 卡片库 ---- */

export function cardLibrarySummary(root) {
  const { cards, warnings } = loadCards(root)
  const anchors = cards.filter((c) => c.kind === 'anchor').length
  const knowledge = cards.filter((c) => c.kind === 'knowledge').length
  return { active: cards.length, anchors, knowledge, warnings }
}

/* ------------------------------------------------ 6.2 权重账本 + 6.3 衰减 ---- */

// 构建权重账本（派生，不改卡片原文、不改原始 weight），并原子写入 usage/weights.json
export function buildWeightLedger(root, { now = new Date(), cfg = {} } = {}) {
  const effective = { ...DEFAULT_CONFIG, ...(cfg || {}) }
  const { cards, warnings } = loadCards(root)
  const usage = loadUsage(root)
  const rows = cards.map((c) => {
    const e = usage.cards[c.id] || null
    const score = compositeScore(c, e, now, effective)
    const reason = exemptReason(c)
    return {
      id: c.id,
      kind: c.kind,
      title: c.title,
      weight: score.first,
      used: e?.used ?? 0,
      shown: e?.shown ?? 0,
      lastUsedAt: e?.lastUsedAt ?? null,
      lastShownAt: e?.lastShownAt ?? null,
      second: score.second,
      decay: score.decay,
      total: score.total,
      exempt: reason !== null,
      exemptReason: reason ?? 'none',
      sinking: reason === null && score.decay < 0,
      createdAt: c.createdAt || '',
    }
  })
  // 综合分降序：少用/衰减的卡自然沉到下面；同分按原始权重、用到次数、id 稳定排序
  rows.sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total
    if (b.weight !== a.weight) return b.weight - a.weight
    if (b.used !== a.used) return b.used - a.used
    return a.id.localeCompare(b.id)
  })
  rows.forEach((r, i) => { r.rank = i + 1 })
  const doc = {
    version: SCHEMA_VERSION,
    generatedAt: isoOf(now),
    config: {
      useBonus: effective.useBonus,
      useCap: effective.useCap,
      decayDays: effective.decayDays,
      decayStep: effective.decayStep,
      decayCap: effective.decayCap,
    },
    summary: {
      active: rows.length,
      exempt: rows.filter((r) => r.exempt).length,
      sinking: rows.filter((r) => r.sinking).length,
    },
    cards: rows,
  }
  writeJsonAtomic(root, PATHS.weights, doc)
  return { doc, file: PATHS.weights, warnings }
}

/* ------------------------------------------------ 6.4 豁免名单 ---- */

export function listExemptions(root) {
  const { cards, warnings } = loadCards(root)
  const rows = []
  for (const c of cards) {
    const reason = exemptReason(c)
    if (reason === null) continue
    rows.push({
      id: c.id, kind: c.kind, title: c.title, weight: c.weight,
      topic: c.topic || '', reason, createdAt: c.createdAt || '',
    })
  }
  rows.sort((a, b) => a.reason.localeCompare(b.reason) || b.weight - a.weight || a.id.localeCompare(b.id))
  return { rows, warnings }
}

/* ------------------------------------------------ 6.5 索引 ---- */

function normTerm(s) {
  return String(s ?? '').trim().toLowerCase()
}

function termsOf(card) {
  const out = []
  const seen = new Set()
  const add = (v) => {
    const t = normTerm(v)
    if (!t || t.length > 40 || seen.has(t)) return
    seen.add(t)
    out.push(t)
  }
  for (const c of card.clues || []) add(c)
  add(card.topic)
  add(card.tag)
  add(card.section)
  return out
}

// 重建主题簇索引 + 线索索引（派生，原子覆盖重算）
export function rebuildIndex(root, { now = new Date() } = {}) {
  const { cards, warnings } = loadCards(root)
  const cuesMap = {}
  const clusters = new Map()
  for (const card of cards) {
    const terms = termsOf(card)
    for (const t of terms) {
      if (!cuesMap[t]) cuesMap[t] = []
      if (!cuesMap[t].includes(card.id)) cuesMap[t].push(card.id)
    }
    const key = card.topic || card.section || '未分类'
    if (!clusters.has(key)) clusters.set(key, { name: key, cards: [], terms: new Map() })
    const cl = clusters.get(key)
    cl.cards.push(card)
    for (const t of terms) cl.terms.set(t, (cl.terms.get(t) || 0) + 1)
  }
  const clusterRows = [...clusters.values()]
    .map((cl) => {
      const titles = cl.cards.map((c) => c.title)
      const subjects = cl.cards.filter((c) => c.kind === 'knowledge').length
      const summary = `共 ${cl.cards.length} 张（锚点 ${cl.cards.length - subjects} / 知识 ${subjects}）：${titles.slice(0, 3).join('、')}${titles.length > 3 ? ' 等' : ''}`
      const cues = [...cl.terms.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 8)
        .map(([t]) => t)
      return { name: cl.name, count: cl.cards.length, summary, cues }
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  const clustersDoc = { version: SCHEMA_VERSION, updatedAt: isoOf(now), clusters: clusterRows }
  const cuesDoc = { version: SCHEMA_VERSION, updatedAt: isoOf(now), map: cuesMap }
  writeJsonAtomic(root, PATHS.clusters, clustersDoc)
  writeJsonAtomic(root, PATHS.cues, cuesDoc)
  return {
    files: { clusters: PATHS.clusters, cues: PATHS.cues },
    cardCount: cards.length,
    clusterCount: clusterRows.length,
    cueCount: Object.keys(cuesMap).length,
    warnings,
  }
}

/* ------------------------------------------------ 6.5 备份 ---- */

function walkFiles(absDir, relPrefix = '') {
  const out = []
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (!relPrefix && e.name === 'backups') continue // 备份里不再套备份，避免自我复制
      out.push(...walkFiles(path.join(absDir, e.name), rel))
    } else if (e.isFile()) {
      out.push(rel)
    }
  }
  return out
}

function slugLabel(label) {
  const s = String(label ?? '').trim().replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '')
  return s ? s.slice(0, 30) : ''
}

// 备份当前数据根到 backups/backup-YYYYMMDD-HHMMSS[-label]/：只新建不覆盖、不动旧备份
export function backupStore(root, { now = new Date(), label = '' } = {}) {
  const abs = assertAllowedRoot(root)
  const stamp = localStamp(now)
  const suffix = slugLabel(label)
  const backupsAbs = path.join(abs, 'backups')
  let name = `backup-${stamp}${suffix ? '-' + suffix : ''}`
  let dup = 2
  while (fs.existsSync(path.join(backupsAbs, name))) {
    name = `backup-${stamp}${suffix ? '-' + suffix : ''}-${dup}`
    dup += 1
  }
  const relDir = `${PATHS.backupsDir}/${name}`
  const files = walkFiles(abs).filter((rel) => {
    // 再次确认不把 backups/ 自己包含进来
    const absFile = path.resolve(abs, rel)
    return !isSameOrInside(absFile, backupsAbs)
  })
  const items = []
  let bytes = 0
  for (const rel of files) {
    const text = readText(root, rel)
    if (text === null) continue
    const size = Buffer.byteLength(text, 'utf8')
    writeNewFile(root, `${relDir}/${rel}`, text)
    items.push({ path: rel, bytes: size, sha256: createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex') })
    bytes += size
  }
  const meta = {
    version: SCHEMA_VERSION,
    kind: 'memory-core-backup',
    createdAt: isoOf(now),
    root: abs,
    label: String(label ?? ''),
    files: items.length,
    bytes,
    items,
    note: '只增备份：新建快照文件夹，不覆盖、不删旧备份；备份不包含 backups/ 自身。每项带 sha256 可校验完整性。',
  }
  writeNewFile(root, `${relDir}/BACKUP.json`, JSON.stringify(meta, null, 2) + '\n')
  return { dir: relDir, files: items.length, bytes, meta }
}

/* ------------------------------------------ 6.6 备份列表 / 校验 / 谨慎恢复 ---- */

const BACKUP_NAME_RE = /^backup-[A-Za-z0-9\u4e00-\u9fa5_-]+$/
const SHA256_RE = /^[a-f0-9]{64}$/
let restoreLock = false

function backupName(name) {
  const value = typeof name === 'string' ? name.trim() : ''
  if (!value || value.length > 140 || !BACKUP_NAME_RE.test(value)) {
    throw new Error('备份名不合法：只接受 backups/ 下的 backup-* 快照目录名')
  }
  return value
}

function inspectBackup(root, name, { hash = true } = {}) {
  const abs = assertAllowedRoot(root)
  const safeName = backupName(name)
  const relDir = `${PATHS.backupsDir}/${safeName}`
  const snapAbs = path.join(abs, PATHS.backupsDir, safeName)
  const backupsAbs = path.join(abs, PATHS.backupsDir)
  const issues = []
  let meta = null
  let legacy = false
  let checkedHashes = 0
  let restoredFiles = []
  let dirStat = null
  try { dirStat = fs.lstatSync(snapAbs) } catch { /* reported below */ }
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return { ok: false, name: safeName, dir: relDir, issues: ['快照目录不存在或不是普通目录'] }
  }
  const metaAbs = path.join(snapAbs, 'BACKUP.json')
  try {
    const metaText = fs.readFileSync(metaAbs, 'utf8')
    meta = JSON.parse(metaText)
  } catch (e) {
    return { ok: false, name: safeName, dir: relDir, issues: ['BACKUP.json 无法读取或不是合法 JSON：' + (e && e.message ? e.message : String(e))] }
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { ok: false, name: safeName, dir: relDir, issues: ['BACKUP.json 内容不是对象'] }
  if (meta.kind !== 'memory-core-backup') issues.push('BACKUP.json 的 kind 不是 memory-core-backup')
  if (meta.version !== SCHEMA_VERSION) issues.push(`备份 schema 版本 ${String(meta.version)} 与当前 ${SCHEMA_VERSION} 不一致`)
  if (!Array.isArray(meta.items)) issues.push('BACKUP.json 缺少 items 列表')
  if (!Number.isInteger(meta.files) || typeof meta.bytes !== 'number' || meta.bytes < 0) issues.push('BACKUP.json 的文件数/字节数不合法')
  const items = Array.isArray(meta.items) ? meta.items : []
  if (Array.isArray(meta.items) && meta.files !== items.length) issues.push('BACKUP.json 的 files 与 items 数量不一致')
  const listed = new Set()
  let totalBytes = 0
  let missingHash = 0
  for (const item of items) {
    if (!item || typeof item.path !== 'string' || !item.path || typeof item.bytes !== 'number' || !Number.isInteger(item.bytes) || item.bytes < 0) {
      issues.push('BACKUP.json 含有不合法的条目')
      continue
    }
    const rel = item.path
    if (rel.includes('\\') || rel.startsWith('/') || rel.split('/').includes('..') || rel.split('/').includes('.') || rel === 'BACKUP.json' || rel === 'backups' || rel.startsWith('backups/')) {
      issues.push(`条目的相对路径不合法：${rel}`)
      continue
    }
    if (listed.has(rel)) { issues.push(`条目重复登记：${rel}`); continue }
    listed.add(rel)
    totalBytes += item.bytes
    const fileAbs = path.resolve(snapAbs, ...rel.split('/'))
    if (!isSameOrInside(fileAbs, snapAbs)) { issues.push(`条目越过快照目录：${rel}`); continue }
    let st = null
    try { st = fs.lstatSync(fileAbs) } catch { /* reported */ }
    if (!st || !st.isFile() || st.isSymbolicLink()) { issues.push(`缺少快照文件：${rel}`); continue }
    const hasHash = typeof item.sha256 === 'string'
    if (!hasHash) {
      missingHash++
      if (st.size !== item.bytes) issues.push(`文件大小不符：${rel}（登记 ${item.bytes}，实际 ${st.size}）`)
      if (!hash) restoredFiles.push({ path: rel, bytes: item.bytes, sha256: null })
      continue
    }
    if (!SHA256_RE.test(item.sha256)) { issues.push(`登记的 sha256 不合法：${rel}`); continue }
    if (st.size !== item.bytes) { issues.push(`文件大小不符：${rel}（登记 ${item.bytes}，实际 ${st.size}）`); continue }
    const buf = fs.readFileSync(fileAbs)
    if (buf.length !== item.bytes) { issues.push(`文件大小不符：${rel}（登记 ${item.bytes}，实际 ${buf.length}）`); continue }
    if (hash) {
      const digest = createHash('sha256').update(buf).digest('hex')
      checkedHashes++
      if (digest !== item.sha256) { issues.push(`文件哈希不符：${rel}`); continue }
    }
    restoredFiles.push({ path: rel, bytes: item.bytes, sha256: item.sha256 })
  }
  if (items.length && missingHash === items.length) legacy = true
  else if (missingHash > 0) issues.push(`有 ${missingHash} 个条目缺少 sha256 指纹（新旧混用无法完整校验）`)
  if (totalBytes !== meta.bytes) issues.push(`字节总数不符：登记 ${String(meta.bytes)}，条目合计 ${totalBytes}`)
  // 快照目录只能有登记过的文件 + BACKUP.json；多出来的（不含 backups/ 内嵌）视为异常。
  try {
    const actual = walkFiles(snapAbs)
    for (const rel of actual) {
      if (rel === 'BACKUP.json') continue
      if (!listed.has(rel)) issues.push(`快照里多出未登记文件：${rel}`)
    }
  } catch (e) {
    issues.push('无法列出快照目录：' + (e && e.message ? e.message : String(e)))
  }
  const hasHashes = items.length > 0 && missingHash === 0
  return {
    ok: issues.length === 0,
    name: safeName,
    dir: relDir,
    createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : null,
    root: typeof meta.root === 'string' ? meta.root : null,
    label: typeof meta.label === 'string' ? meta.label : '',
    version: meta.version ?? null,
    expectedVersion: SCHEMA_VERSION,
    files: items.length,
    bytes: totalBytes,
    hasHashes,
    legacy,
    checkedHashes,
    issues,
    verifiedAt: isoOf(new Date()),
    meta,
    filesVerified: restoredFiles,
  }
}

// 只读列出 backups/ 下的快照，旧的在前向后兼容；不计算哈希（校验单独按需触发）。
export function listBackups(root) {
  const abs = assertAllowedRoot(root)
  const backupsAbs = path.join(abs, PATHS.backupsDir)
  if (!fs.existsSync(backupsAbs)) return []
  const rows = []
  for (const e of fs.readdirSync(backupsAbs, { withFileTypes: true })) {
    if (!e.isDirectory() || !BACKUP_NAME_RE.test(e.name)) continue
    const r = inspectBackup(root, e.name, { hash: false })
    rows.push({
      name: r.name || e.name,
      dir: r.dir || `${PATHS.backupsDir}/${e.name}`,
      createdAt: r.createdAt || null,
      label: r.label || '',
      files: Number.isInteger(r.files) ? r.files : null,
      bytes: typeof r.bytes === 'number' ? r.bytes : null,
      hasHashes: !!r.hasHashes,
      legacy: !!r.legacy,
      version: r.version ?? null,
      error: r.ok ? '' : (r.issues || []).join('；'),
    })
  }
  return rows.sort((a, b) => String(b.createdAt || b.name).localeCompare(String(a.createdAt || a.name)) || b.name.localeCompare(a.name))
}

export function verifyBackup(root, { name } = {}) {
  const r = inspectBackup(root, name, { hash: true })
  return {
    ok: r.ok,
    name: r.name,
    dir: r.dir,
    createdAt: r.createdAt || null,
    label: r.label || '',
    files: r.files ?? 0,
    bytes: r.bytes ?? 0,
    hasHashes: !!r.hasHashes,
    legacy: !!r.legacy,
    checkedHashes: r.checkedHashes ?? 0,
    issues: r.issues || [],
    verifiedAt: r.verifiedAt || isoOf(new Date()),
  }
}

function atomicReplaceText(absPath, text) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  const tmp = `${absPath}.restore-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, absPath)
}

function applySnapshot(abs, snapAbs, filesVerified) {
  const backupsAbs = path.join(abs, PATHS.backupsDir)
  // 备份里只含文本文件；按 utf8 读回后逐字节与登记指纹再核一次，然后逐文件临时写入+改名。
  for (const item of filesVerified) {
    const src = path.resolve(snapAbs, ...item.path.split('/'))
    const dst = path.resolve(abs, ...item.path.split('/'))
    if (!isSameOrInside(src, snapAbs) || !isSameOrInside(dst, abs) || isSameOrInside(dst, backupsAbs)) throw new Error('恢复目标越界：' + item.path)
    const text = fs.readFileSync(src, 'utf8')
    const size = Buffer.byteLength(text, 'utf8')
    if (size !== item.bytes) throw new Error('恢复前复核大小失败：' + item.path)
    if (item.sha256) {
      const digest = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
      if (digest !== item.sha256) throw new Error('恢复前复核哈希失败：' + item.path)
    }
    atomicReplaceText(dst, text)
  }
  // 删除快照里没有、当前库里多出来的旧文件（绝不碰 backups/）；最后再删，避免中途少文件。
  const keep = new Set(filesVerified.map((x) => x.path))
  keep.add('backups')
  const removed = []
  for (const rel of walkFiles(abs)) {
    if (rel.startsWith('backups/')) continue
    if (keep.has(rel)) continue
    const target = path.resolve(abs, ...rel.split('/'))
    if (!isSameOrInside(target, abs) || isSameOrInside(target, backupsAbs)) throw new Error('清理越界：' + rel)
    fs.unlinkSync(target)
    removed.push(rel)
  }
  return removed
}

// 从备份恢复（谨慎版）：先全量校验 → 再给当前库做一份「恢复前自动」备份 → 逐文件临时写入+改名 → 复核 → 失败按安全备份回滚。
export function restoreBackup(root, { name, confirm, now = new Date() } = {}) {
  if (confirm !== '恢复') throw new Error('缺少恢复确认：请确认「恢复」后再试；当前记忆库未改动')
  if (restoreLock) throw new Error('已有恢复正在进行，请稍后再试')
  const abs = assertAllowedRoot(root)
  const safeName = backupName(name)
  // 先校验参数再上锁：缺名字/名字不合法这类早退错误不能把锁留在手里。
  restoreLock = true
  const relDir = `${PATHS.backupsDir}/${safeName}`
  const snapAbs = path.join(abs, PATHS.backupsDir, safeName)
  const historyRel = `${PATHS.backupsDir}/.restore-history.jsonl`
  let safety = null
  let verified = null
  const audit = (rec) => {
    try { fs.mkdirSync(path.join(abs, PATHS.backupsDir), { recursive: true }); fs.appendFileSync(path.join(abs, historyRel), JSON.stringify({ at: isoOf(now), ...rec }) + '\n', 'utf8') } catch { /* 审计失败不覆盖主错误 */ }
  }
  try {
    verified = inspectBackup(abs, safeName, { hash: true })
    if (!verified.ok) throw new Error('备份校验未通过，当前记忆库未改动：' + verified.issues.slice(0, 4).join('；'))
    // 先完整读入要恢复的内容，排除在后续步骤里才发现快照不可读。
    const payload = verified.filesVerified.map((item) => {
      const text = fs.readFileSync(path.resolve(snapAbs, ...item.path.split('/')), 'utf8')
      if (Buffer.byteLength(text, 'utf8') !== item.bytes) throw new Error('快照文件大小不符：' + item.path)
      if (item.sha256 && createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex') !== item.sha256) throw new Error('快照文件哈希不符：' + item.path)
      return { ...item, text }
    })
    // 在动任何文件前，先给当前库留安全备份（备份只增不删）。
    safety = backupStore(abs, { now, label: '恢复前自动' })
    const removed = applySnapshot(abs, snapAbs, payload)
    // 恢复完成后再对当前库做一次全量核对：既查目标内容，也查文件集合一致。
    const actualNow = walkFiles(abs).filter((rel) => !rel.startsWith('backups/'))
    const expect = new Set(payload.map((x) => x.path))
    const missing = [...expect].filter((p) => !actualNow.includes(p))
    const extra = actualNow.filter((p) => !expect.has(p))
    const bad = payload.filter((item) => {
      const dst = path.resolve(abs, ...item.path.split('/'))
      if (!fs.existsSync(dst)) return true
      const buf = fs.readFileSync(dst)
      if (buf.length !== item.bytes) return true
      return item.sha256 ? createHash('sha256').update(buf).digest('hex') !== item.sha256 : false
    })
    if (missing.length || extra.length || bad.length) throw new Error(`恢复后复核不一致（缺 ${missing.length} / 多 ${extra.length} / 内容不符 ${bad.length}）`)
    const result = {
      ok: true,
      name: safeName,
      dir: relDir,
      createdAt: verified.createdAt,
      label: verified.label,
      restoredFiles: payload.length,
      removedExtraFiles: removed,
      safetyBackup: safety.dir,
      legacy: verified.legacy,
      checkedHashes: verified.checkedHashes,
      restoredAt: isoOf(now),
    }
    audit({ action: 'restore', ok: true, backup: safeName, restoredFiles: payload.length, removedExtras: removed.length, safetyBackup: safety.dir, legacy: verified.legacy })
    return result
  } catch (e) {
    const message = e && e.message ? e.message : String(e)
    let rollback = null
    if (safety) {
      // 用刚生成的安全备份把当前库恢复到动刀前；即使回滚失败也写明安全备份位置。
      try {
        const sName = path.posix.basename(safety.dir)
        const s = inspectBackup(abs, sName, { hash: true })
        if (!s.ok) throw new Error((s.issues || []).join('；'))
        applySnapshot(abs, path.join(abs, PATHS.backupsDir, sName), s.filesVerified)
        rollback = { ok: true, backup: safety.dir }
      } catch (re) {
        rollback = { ok: false, backup: safety.dir, error: re && re.message ? re.message : String(re) }
      }
    }
    audit({ action: 'restore', ok: false, backup: safeName, error: message.slice(0, 300), safetyBackup: safety ? safety.dir : null, rollback })
    const tail = rollback ? (rollback.ok ? `已自动回滚到恢复前状态（安全备份：${safety.dir}）` : `自动回滚失败：${rollback.error}；请人工用安全备份 ${safety.dir} 恢复`) : '当前记忆库未改动'
    throw new Error('恢复失败：' + message + '；' + tail)
  } finally {
    restoreLock = false
  }
}

// MM-1 画面卡（手工小试点）：只保存派生摘要/标签 + 原图指针，不复制原图、不自动注入召回。
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { PATHS } from './contract.js'

const ID_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5_-]{0,79}$/
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp'])

function nowIso(now) {
  const d = now instanceof Date ? now : new Date(now)
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString()
}

function parseIso(v, field) {
  if (v === undefined || v === null || v === '') return null
  const d = new Date(v)
  if (!Number.isFinite(d.getTime())) throw new Error(`${field} 不是有效时间`)
  return d.toISOString()
}

function cleanText(v, max = 400) {
  return String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max)
}

function listField(v, max = 16) {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(/[,，、\n]/)
  return [...new Set(arr.map((x) => cleanText(x, 40)).filter(Boolean))].slice(0, max)
}

function cardsDir(root) {
  const dir = path.join(root, PATHS.visualCardsDir)
  mkdirSync(dir, { recursive: true })
  return dir
}

function sha256File(file) {
  return crypto.createHash('sha256').update(readFileSync(file)).digest('hex')
}

function tokensOf(text) {
  const out = new Set()
  const s = String(text ?? '').toLowerCase()
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) out.add(m[0])
  for (const m of s.matchAll(/[\u4e00-\u9fa5]+/g)) {
    const run = m[0]
    if (run.length <= 6) out.add(run)
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
  }
  return out
}

function cardFile(root, id) {
  return path.join(cardsDir(root), `${id}.json`)
}

export function addVisualCard(root, input = {}, { now = new Date() } = {}) {
  const originalPath = path.resolve(cleanText(input.originalPath, 1000))
  if (!originalPath || !existsSync(originalPath) || !statSync(originalPath).isFile()) throw new Error('原图找不到：originalPath 必须是存在的图片文件')
  const ext = path.extname(originalPath).toLowerCase()
  if (!IMAGE_EXT.has(ext)) throw new Error('原图只支持 jpg / jpeg / png / webp')
  const title = cleanText(input.title, 80)
  const scene = cleanText(input.scene, 400)
  if (!title) throw new Error('title 必填')
  if (!scene) throw new Error('scene 必填（2–3 句场景摘要）')
  let id = cleanText(input.id, 80)
  if (id && !ID_RE.test(id)) throw new Error('id 只能含中英文、数字、下划线和短横线')
  if (!id) id = `vc-${nowIso(now).replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`
  const dir = cardsDir(root)
  const file = path.join(dir, `${id}.json`)
  if (existsSync(file)) throw new Error(`画面卡 id 已存在：${id}`)
  const stat = statSync(originalPath)
  const card = {
    schemaVersion: 1,
    cardType: 'visual',
    derived: true,
    id,
    title,
    originalPath,
    originalFileName: path.basename(originalPath),
    originalSha256: sha256File(originalPath),
    bytes: stat.size,
    photographer: cleanText(input.photographer, 40) || '用户',
    capturedAt: parseIso(input.capturedAt, 'capturedAt'),
    receivedAt: parseIso(input.receivedAt || nowIso(now), 'receivedAt'),
    scene,
    moodTags: listField(input.moodTags),
    subjects: listField(input.subjects),
    keywords: listField(input.keywords),
    relatedCardIds: listField(input.relatedCardIds, 20),
    relatedConversation: cleanText(input.relatedConversation, 160) || null,
    validUntil: parseIso(input.validUntil, 'validUntil'),
    createdAt: nowIso(now),
    privacy: 'local-only',
  }
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(card, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return card
}

function loadAll(root) {
  const dir = cardsDir(root)
  const out = []
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    try {
      const card = JSON.parse(readFileSync(path.join(dir, name), 'utf8'))
      if (card && card.cardType === 'visual' && card.id) out.push({ card, file: path.join(dir, name) })
    } catch { /* 坏文件不阻断其它画面卡 */ }
  }
  return out
}

function sourceGone(card) {
  try {
    if (!existsSync(card.originalPath)) return true
    return sha256File(card.originalPath) !== card.originalSha256
  } catch { return true }
}

function prune(root, entry) {
  try { unlinkSync(entry.file); return true } catch { return false }
}

function isExpired(card, now) {
  return !!card.validUntil && new Date(card.validUntil).getTime() <= new Date(now).getTime()
}

export function searchVisualCards(root, query, { topK = 3, now = new Date() } = {}) {
  const q = cleanText(query, 200)
  const qt = tokensOf(q)
  const hits = []
  let pruned = 0
  if (!q || qt.size === 0) return { hits, pruned, total: loadAll(root).length }
  let total = 0
  for (const entry of loadAll(root)) {
    if (sourceGone(entry.card)) { if (prune(root, entry)) pruned++; continue }
    if (isExpired(entry.card, now)) continue
    total++
    const c = entry.card
    const hay = [c.title, c.scene, c.keywords.join(' '), c.moodTags.join(' '), c.subjects.join(' '), c.photographer].join(' ').toLowerCase()
    const matched = [...qt].filter((t) => hay.includes(t))
    if (matched.length === 0) continue
    const coverage = matched.length / qt.size
    if (coverage < 0.25) continue
    hits.push({ card: c, score: Number((coverage * 10).toFixed(3)), matched })
  }
  hits.sort((a, b) => b.score - a.score || String(b.card.capturedAt || b.card.createdAt).localeCompare(String(a.card.capturedAt || a.card.createdAt)))
  return { hits: hits.slice(0, Math.max(1, Math.min(10, Number(topK) || 3))), pruned, total }
}

export function listVisualCards(root, { now = new Date() } = {}) {
  const cards = []
  let pruned = 0
  let expired = 0
  for (const entry of loadAll(root)) {
    if (sourceGone(entry.card)) { if (prune(root, entry)) pruned++; continue }
    if (isExpired(entry.card, now)) { expired++; continue }
    cards.push(entry.card)
  }
  cards.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return { cards, pruned, expired }
}

export function removeVisualCard(root, id) {
  const clean = cleanText(id, 80)
  if (!ID_RE.test(clean)) throw new Error('id 不合法')
  const file = cardFile(root, clean)
  if (!existsSync(file)) throw new Error(`画面卡不存在：${clean}`)
  unlinkSync(file)
  return { removed: clean, note: '只删了派生画面卡，没有删原图' }
}

export function formatVisualHit(hit) {
  const c = hit.card
  const tags = c.moodTags.length ? `｜氛围：${c.moodTags.join('、')}` : ''
  const cap = c.capturedAt ? `｜拍摄：${c.capturedAt}` : ''
  return `${c.id}｜${c.title}${cap}${tags}\n  场景：${c.scene}\n  原图：${c.originalPath}`
}

// 睡觉整理 · 巩固层（Step 3）：
// 3.1 晚间初筛 initialReview —— 翻当天 journal，把当天 candidate 全提名（漏了次日早安补做并记 auto-fill）
// 3.2 早安转正 promoteCandidate —— 定 weight/tone/主题，新建锚点卡 / 知识条目（只新建不覆盖）
// 3.3 降权区 demoteStale —— 超过 demoteDays 天没被选中的候选追加 demoted 快照，不删
// 3.4 巩固日志 listConsolidationLog —— 每次初筛/补做/转正/降权都追加到 logs/consolidation/YYYY-MM-DD.jsonl

import {
  PATHS, TONES, EXEMPT_REASONS, validateCandidate, validateConsolidationLog,
  consolidationLogPath, dayStamp,
} from './contract.js'
import {
  appendJsonl, writeNewFile, readJsonl, foldById,
} from './boundary.js'
import {
  toLocalIso, normalizeClues, listAllCandidates, listJsonlFiles, readJournal,
} from './capture.js'
import { readAutoPolicy, autoAssignCard } from './mode-auto.js'

function pad(n) { return String(n).padStart(2, '0') }

function dayFromIso(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(iso || ''))
  if (m) return m[1]
  return dayStamp(new Date(iso))
}

function assertDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) throw new Error('day 格式应为 YYYY-MM-DD')
  return day
}

function stampOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function newId(prefix, now = new Date()) {
  return `${prefix}-${stampOf(now)}-${Math.random().toString(36).slice(2, 6)}`
}

function yamlStr(v) {
  return JSON.stringify(String(v ?? ''))
}

// MEM-2 复核时峰值卡先看；组内仍按原 createdAt 升序，不改变初筛"全部提名一次"的性质。
function peakFirst(a, b) {
  return (Number(b.emotionalPeak === true) - Number(a.emotionalPeak === true))
    || String(a.createdAt).localeCompare(String(b.createdAt))
}

// 找到候选所在的那天的 JSONL 与最新快照
export function findCandidate(root, id) {
  for (const f of listJsonlFiles(root, PATHS.candidatesDir)) {
    const rel = `${PATHS.candidatesDir}/${f}`
    const rows = readJsonl(root, rel)
    if (rows.some((r) => r && r.id === id)) {
      return { file: rel, record: foldById(rows).get(id) }
    }
  }
  return null
}

function appendCandidateSnapshot(root, file, rec) {
  const v = validateCandidate(rec)
  if (!v.ok) throw new Error('候选卡快照字段不合法：' + v.errors.join('；'))
  appendJsonl(root, file, rec)
}

function logEntry(root, now, rec) {
  const full = {
    id: newId('log', now),
    at: toLocalIso(now),
    ...rec,
  }
  const v = validateConsolidationLog(full)
  if (!v.ok) throw new Error('巩固日志字段不合法：' + v.errors.join('；'))
  appendJsonl(root, consolidationLogPath(now), full)
  return full
}

/* ------------------------------------------------ 3.1 晚间初筛 ---- */

export function initialReview(root, { day, now = new Date() } = {}) {
  const today = dayStamp(now)
  const forDay = day ? assertDay(day) : today
  const journal = readJournal(root, forDay)
  const all = listAllCandidates(root)
  const todays = all
    .filter((c) => c.status === 'candidate' && dayFromIso(c.createdAt) === forDay)
    .sort(peakFirst)
  const carried = all
    .filter((c) => c.status === 'candidate' && dayFromIso(c.createdAt) < forDay)
    .sort(peakFirst)
  const catchUp = forDay < today
  const log = logEntry(root, now, {
    action: catchUp ? 'auto-fill' : 'initial-review',
    forDay,
    note: catchUp ? `早安补做 ${forDay} 的晚间初筛（当晚未收工）` : `晚间初筛 ${forDay}：小账本 + 当天候选全提名`,
    journalFound: journal !== null,
    nominations: todays.map((c) => c.id),
    carriedOver: carried.map((c) => c.id),
  })
  return {
    forDay,
    catchUp,
    journalFound: journal !== null,
    journal: journal ?? '',
    nominations: todays,
    carriedOver: carried,
    log,
  }
}

// 某天是否已经有过初筛/补做记录（只读，不追加日志）。手动立即初筛和自动流程都用它做幂等判断。
export function initialReviewForDay(root, day) {
  const wanted = assertDay(day)
  const files = listJsonlFiles(root, PATHS.consolidationLogDir)
  let found = null
  for (const f of files) {
    for (const r of readJsonl(root, `${PATHS.consolidationLogDir}/${f}`)) {
      if (r && (r.action === 'initial-review' || r.action === 'auto-fill') && r.forDay === wanted) found = r
    }
  }
  return found
}

// 最近一次初筛/补做记录（只看日志，不猜）
export function lastInitialReview(root) {
  const files = listJsonlFiles(root, PATHS.consolidationLogDir)
  let last = null
  for (const f of files) {
    for (const r of readJsonl(root, `${PATHS.consolidationLogDir}/${f}`)) {
      if (r && (r.action === 'initial-review' || r.action === 'auto-fill')) last = r
    }
  }
  return last
}

/* ------------------------------------------------ 3.2 早安转正 ---- */

function buildAnchorText({ id, title, weight, tone, topic, scene, clues, eventId, createdAt, exempt, body, emotionalPeak, peakWhy }) {
  const lines = [
    '---',
    `id: ${yamlStr(id)}`,
    `title: ${yamlStr(title)}`,
    `weight: ${weight}`,
    `tone: ${yamlStr(tone)}`,
    `topic: ${yamlStr(topic)}`,
    `scene: ${yamlStr(scene)}`,
    `clues: ${JSON.stringify(clues)}`,
    `eventId: ${yamlStr(eventId)}`,
    `createdAt: ${yamlStr(createdAt)}`,
    ...(emotionalPeak === true ? ['emotional_peak: true', `peak_why: ${yamlStr(peakWhy)}`] : []),
    'status: active',
    `exempt: ${yamlStr(exempt)}`,
    'supersedes: ""',
    'supersededBy: ""',
    '---',
    '',
    String(body).trim(),
    '',
  ]
  return lines.join('\n')
}

function buildKnowledgeText({ id, title, section, tag, source, useWhen, notWhen, created, weight, clues, eventId, exempt, content }) {
  const lines = [
    '---',
    `id: ${yamlStr(id)}`,
    `title: ${yamlStr(title)}`,
    `section: ${yamlStr(section)}`,
    `tag: ${yamlStr(tag)}`,
    `source: ${yamlStr(source)}`,
    `useWhen: ${yamlStr(useWhen)}`,
    `notWhen: ${yamlStr(notWhen)}`,
    `created: ${yamlStr(created)}`,
    'status: active',
    `weight: ${weight}`,
    `clues: ${JSON.stringify(clues)}`,
    `eventId: ${yamlStr(eventId)}`,
    `exempt: ${yamlStr(exempt)}`,
    'supersedes: ""',
    'supersededBy: ""',
    '---',
    '',
    String(content).trim(),
    '',
  ]
  return lines.join('\n')
}

function normalizeExempt(input, weight) {
  let v = input
  if (v === undefined || v === null || v === '' || v === false) v = weight === 5 ? 'weight5' : 'none'
  if (v === true) v = 'true'
  v = String(v)
  if (v === 'none' || v === 'false' || v === 'true') return v
  if (EXEMPT_REASONS.includes(v)) return v
  throw new Error(`exempt 必须是 none / ${EXEMPT_REASONS.join(' / ')}`)
}

export function promoteCandidate(root, input = {}, { now = new Date() } = {}) {
  const candidateId = String(input.candidateId || '').trim()
  if (!candidateId) throw new Error('candidateId 必填')
  const found = findCandidate(root, candidateId)
  if (!found) throw new Error(`找不到候选：${candidateId}`)
  const cand = found.record
  if (cand.status !== 'candidate') throw new Error(`候选 ${candidateId} 当前状态是 ${cand.status}，只有 candidate 才能转正`)
  const weight = Number(input.weight)
  if (!Number.isInteger(weight) || weight < 1 || weight > 5) throw new Error('weight 必须是 1-5 的整数')
  const kind = input.kind || (cand.kindHint === 'knowledge' ? 'knowledge' : 'anchor')
  if (!['anchor', 'knowledge', 'both'].includes(kind)) throw new Error('kind 必须是 anchor / knowledge / both')
  const tone = input.tone === undefined ? (cand.tone || '') : String(input.tone)
  if (tone !== '' && !TONES.includes(tone)) throw new Error(`tone 必须是 ${TONES.join('/')} 或空`)
  const topic = input.topic === undefined ? (cand.topic || '') : String(input.topic).trim()
  const scene = input.scene === undefined ? (cand.scene || '') : String(input.scene).trim()
  const clues = input.clues === undefined ? normalizeClues(cand.clues || []) : normalizeClues(input.clues)
  const title = String(input.title ?? cand.title).trim()
  const body = String(input.body ?? cand.body).trim()
  const exempt = normalizeExempt(input.exempt, weight)
  const createdAt = toLocalIso(now)
  const anchorId = input.cardId ? String(input.cardId) : newId('card', now)
  const knowId = input.knowledgeId ? String(input.knowledgeId) : newId('know', now)
  if (!title || !body) throw new Error('title 和 body 不能为空')

  const cards = []
  if (kind === 'anchor' || kind === 'both') {
    const rel = `${PATHS.anchorsDir}/${anchorId}.md`
    const text = buildAnchorText({ id: anchorId, title, weight, tone, topic, scene, clues, eventId: cand.eventId, createdAt, exempt, body, emotionalPeak: cand.emotionalPeak === true, peakWhy: cand.peakWhy || '' })
    cards.push({ id: anchorId, kind: 'anchor', rel, text })
  }
  if (kind === 'knowledge' || kind === 'both') {
    const section = String(input.section ?? cand.section ?? '未分类').trim() || '未分类'
    const tag = String(input.tag ?? cand.tag ?? '').trim()
    const source = String(input.source ?? cand.source ?? '').trim()
    const useWhen = String(input.useWhen ?? cand.useWhen ?? '').trim()
    const notWhen = String(input.notWhen ?? cand.notWhen ?? '').trim()
    const content = String(input.content ?? cand.content ?? body).trim()
    const rel = `${PATHS.knowledgeEntriesDir}/${knowId}.md`
    const text = buildKnowledgeText({ id: knowId, title, section, tag, source, useWhen, notWhen, created: createdAt, weight, clues, eventId: cand.eventId, exempt, content })
    cards.push({ id: knowId, kind: 'knowledge', rel, text })
  }
  // 先写卡片（wx：已存在就报错，不覆盖旧卡）
  for (const c of cards) writeNewFile(root, c.rel, c.text)

  const updated = {
    ...cand,
    status: 'promoted',
    weight,
    tone,
    topic,
    clues,
    promotedRef: cards.map((c) => c.id).join(','),
    updatedAt: createdAt,
  }
  if (!scene) delete updated.scene
  else updated.scene = scene
  appendCandidateSnapshot(root, found.file, updated)

  const logs = []
  for (const c of cards) {
    logs.push(logEntry(root, now, {
      action: 'promote',
      candidateId,
      cardId: c.id,
      from: 'candidate',
      to: 'promoted',
      note: `转正为${c.kind === 'anchor' ? '锚点卡' : '知识条目'}「${title}」（weight ${weight}，tone ${tone || '无'}，主题 ${topic || '未定'}）`,
    }))
  }
  // 新卡自动归属（MODE-3）：不覆盖已有归属；失败不破坏已写好的卡与日志，但如实上报。
  const attributions = []
  let attributionError = null
  try {
    const policy = readAutoPolicy(root)
    for (const c of cards) {
      const full = {
        id: c.id, kind: c.kind, title, body,
        topic, scene,
        tag: String(input.tag ?? cand.tag ?? ''),
        section: String(input.section ?? cand.section ?? ''),
        source: String(input.source ?? cand.source ?? ''),
        useWhen: String(input.useWhen ?? cand.useWhen ?? ''),
        notWhen: String(input.notWhen ?? cand.notWhen ?? ''),
        clues, file: c.rel,
      }
      const r = autoAssignCard(root, full, {
        originMode: input.originMode || undefined,
        aiBucket: input.aiBucket || undefined,
        aiSharedCategory: input.aiSharedCategory || undefined,
        aiReason: input.aiReason || undefined,
        policy, now, sourceEventId: cand.eventId,
      })
      attributions.push({ cardId: c.id, ...r })
    }
  } catch (e) {
    attributionError = e.message || String(e)
  }
  return {
    candidateId,
    cards: cards.map((c) => ({ id: c.id, kind: c.kind, rel: c.rel })),
    candidate: updated,
    logs,
    attributions,
    attributionError,
  }
}

/* ------------------------------------------ 3.5 人工复核：丢弃候选 ---- */
// 收件箱里的「不留」：只给候选追加一条 dropped 快照并记日志，不删历史、不碰任何长期卡。
export function dismissCandidate(root, input = {}, { now = new Date() } = {}) {
  const candidateId = String(input.candidateId || '').trim()
  if (!candidateId) throw new Error('candidateId 必填')
  const found = findCandidate(root, candidateId)
  if (!found) throw new Error(`找不到候选：${candidateId}`)
  const cand = found.record
  if (cand.status !== 'candidate') throw new Error(`候选 ${candidateId} 当前状态是 ${cand.status}，只有 candidate 才能丢弃`)
  const reason = String(input.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
  const updated = {
    ...cand,
    status: 'dropped',
    updatedAt: toLocalIso(now),
    dismissedAt: toLocalIso(now),
  }
  if (reason) updated.dismissedReason = reason
  appendCandidateSnapshot(root, found.file, updated)
  const log = logEntry(root, now, {
    action: 'drop',
    candidateId,
    from: 'candidate',
    to: 'dropped',
    note: `人工复核后不留「${cand.title}」${reason ? `：${reason}` : ''}`,
  })
  return { candidateId, candidate: updated, log }
}

/* ------------------------------------------------ 3.3 降权区 ---- */

export function demoteStale(root, { now = new Date(), demoteDays = 7 } = {}) {
  const days = Number(demoteDays)
  if (!Number.isFinite(days) || days < 0) throw new Error('demoteDays 必须是非负数字')
  const all = listAllCandidates(root)
  const at = toLocalIso(now)
  const demoted = []
  const logs = []
  for (const cand of all) {
    if (cand.status !== 'candidate') continue
    const created = new Date(cand.createdAt).getTime()
    if (!Number.isFinite(created)) continue
    const ageDays = (now.getTime() - created) / 86400000
    if (ageDays < days) continue
    const found = findCandidate(root, cand.id)
    const updated = {
      ...cand,
      status: 'demoted',
      demotedAt: at,
      updatedAt: at,
    }
    appendCandidateSnapshot(root, found.file, updated)
    const log = logEntry(root, now, {
      action: 'demote',
      candidateId: cand.id,
      from: 'candidate',
      to: 'demoted',
      note: `超过 ${days} 天没被选中：降权沉底（不删）「${cand.title}」`,
    })
    demoted.push(updated)
    logs.push(log)
  }
  return { demoted, logs, demoteDays: days }
}

/* ------------------------------------------------ 3.4 巩固日志 ---- */

export function listConsolidationLog(root, { day, limit = 20 } = {}) {
  let files = listJsonlFiles(root, PATHS.consolidationLogDir)
  if (day) {
    assertDay(day)
    files = files.filter((f) => f === `${day}.jsonl`)
  }
  const out = []
  for (const f of files) {
    const rel = `${PATHS.consolidationLogDir}/${f}`
    for (const r of readJsonl(root, rel)) {
      if (r && typeof r === 'object') out.push(r)
    }
  }
  out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
  return out.slice(0, n)
}

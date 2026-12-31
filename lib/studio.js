// 记忆核心前端 · 只读视图与干跑服务。
// 这一层不直接写盘：读视图只读卡片/用量/候选/挂念/配置；回忆测试台按当前引擎只读试跑
// （向量走 recallVector 纯查询，关键词走 rankCards），绝不调用 recall()/recallSmart()/markUsed()/saveUsage()，
// 所以不会增加 shown、冷却、用到账或任何自动化状态。

import { PATHS, SCHEMA_VERSION, TONES } from './contract.js'
import { manifest } from './boundary.js'
import {
  loadCards, loadUsage, rankCards,
} from './retrieve.js'
import { recallVector } from './vector-index.js'
import { compositeScore } from './contract.js'
import { listAllCandidates, storeSummary } from './capture.js'
import { cardLibrarySummary } from './maintain.js'
import { listConsolidationLog } from './consolidate.js'
import { listAllPending, pendingView } from './pending.js'
import { configReport } from './configpanel.js'
import { loadAutoState, pendingReviewCandidates, openPendingCards } from './routine.js'

const CONFIG_GROUPS = Object.freeze({
  autoOrganize: 'control', autoRecall: 'control', reviewGapHours: 'control', eveningHour: 'control',
  recallTopK: 'recall', recallClueLimit: 'recall', recallMinRelevance: 'recall', recallExemptQuota: 'recall',
  recallTopicQuota: 'recall', recallCooldownMinutes: 'recall',
  useBonus: 'weight', useCap: 'weight', decayDays: 'weight', decayStep: 'weight', decayCap: 'weight', demoteDays: 'weight',
  recallHook: 'advanced', autoIndex: 'advanced', autoBackupOnStart: 'advanced',
})

function errorText(e) {
  return e && e.message ? e.message : String(e)
}

function publicCard(card) {
  return {
    id: card.id,
    kind: card.kind,
    title: card.title,
    body: card.body,
    weight: card.weight,
    tone: card.tone || '',
    topic: card.topic || card.section || '未分类',
    rawTopic: card.topic || '',
    section: card.section || '',
    tag: card.tag || '',
    source: card.source || '',
    scene: card.scene || '',
    useWhen: card.useWhen || '',
    notWhen: card.notWhen || '',
    clues: Array.isArray(card.clues) ? card.clues : [],
    createdAt: card.createdAt || '',
    exemptFlag: !!card.exemptFlag,
    exemptReason: card.exemptReason || (card.exempt && card.exempt !== 'none' ? String(card.exempt) : ''),
    supersedes: card.supersedes || '',
  }
}

function libraryRows(root, cfg, now) {
  const { cards, warnings } = loadCards(root)
  const usage = loadUsage(root)
  const rows = cards.map((card) => {
    const u = usage.cards?.[card.id] || null
    return {
      ...publicCard(card),
      shown: u?.shown || 0,
      used: u?.used || 0,
      lastShownAt: u?.lastShownAt || null,
      lastUsedAt: u?.lastUsedAt || null,
      score: compositeScore(card, u, now, cfg),
    }
  })
  return { rows, warnings }
}

// 列表与概览只发摘要，不把正文全文搬给页面；全文由 readLibraryCard 按需取。
function cardSummary(row) {
  const flat = String(row.body || '').replace(/\s+/g, ' ').trim()
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    excerpt: flat.length > 150 ? flat.slice(0, 150) + '…' : flat,
    weight: row.weight,
    tone: row.tone,
    topic: row.topic,
    section: row.section,
    tag: row.tag,
    clues: row.clues.slice(0, 4),
    createdAt: row.createdAt,
    exemptFlag: row.exemptFlag,
    shown: row.shown,
    used: row.used,
    lastShownAt: row.lastShownAt,
    lastUsedAt: row.lastUsedAt,
    score: row.score,
  }
}

const LIBRARY_PAGE_SIZE = 24
const LIBRARY_PAGE_SIZE_MAX = 48

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) return fallback
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < 1) return fallback
  return Math.min(n, max)
}

function truthy(value) {
  return ['1', 'true', 'yes', 'on', 'used'].includes(String(value ?? '').trim().toLowerCase())
}

function recentFirst(a, b) {
  return String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || a.title.localeCompare(b.title, 'zh')
}

function topicName(card) {
  return card.topic || card.section || '未分类'
}

function libraryCounts(rows) {
  const topicMap = new Map()
  let anchors = 0
  let knowledge = 0
  let used = 0
  for (const row of rows) {
    if (row.kind === 'knowledge') knowledge++
    else anchors++
    if (row.used > 0) used++
    const name = topicName(row)
    topicMap.set(name, (topicMap.get(name) || 0) + 1)
  }
  const topics = [...topicMap.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
  return { total: rows.length, anchors, knowledge, used, topics }
}

function searchableText(row) {
  return [
    row.title, row.body, row.topic, row.rawTopic, row.section, row.tag, row.tone,
    row.scene, row.source, row.useWhen, row.notWhen, row.exemptReason,
    ...(row.clues || []),
  ].join('\n').toLowerCase()
}

// 后端目录：真实分页 + 后端筛选/搜索。只读，不写任何文件。
export function readLibrary(root, cfg, options = {}) {
  const { now = new Date() } = options
  const { rows, warnings } = libraryRows(root, cfg, now)
  const countsAll = libraryCounts(rows)
  const q = String(options.q ?? options.query ?? '').trim().slice(0, 200)
  const needle = q.toLowerCase()
  const kind = ['anchor', 'knowledge'].includes(String(options.kind || '')) ? String(options.kind) : 'all'
  const topic = String(options.topic && options.topic !== 'all' ? options.topic : '').trim().slice(0, 120)
  const onlyUsed = truthy(options.used) || truthy(options.onlyUsed)
  const sort = String(options.sort || 'recent') === 'topic' ? 'topic' : 'recent'
  const pageSize = positiveInt(options.pageSize ?? options.page_size, LIBRARY_PAGE_SIZE, LIBRARY_PAGE_SIZE_MAX)

  let filtered = rows.filter((row) => {
    if (kind !== 'all' && row.kind !== kind) return false
    if (topic && topicName(row) !== topic) return false
    if (onlyUsed && !(row.used > 0)) return false
    if (needle && !searchableText(row).includes(needle)) return false
    return true
  })

  if (sort === 'topic') {
    const frequencies = new Map(filtered.map((row) => [topicName(row), 0]))
    for (const row of filtered) frequencies.set(topicName(row), frequencies.get(topicName(row)) + 1)
    filtered = [...filtered].sort((a, b) =>
      (frequencies.get(topicName(b)) - frequencies.get(topicName(a)))
      || topicName(a).localeCompare(topicName(b), 'zh')
      || recentFirst(a, b))
  } else {
    filtered = [...filtered].sort(recentFirst)
  }

  const total = filtered.length
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(positiveInt(options.page, 1), pageCount)
  const start = (page - 1) * pageSize
  const cards = filtered.slice(start, start + pageSize).map(cardSummary)
  return {
    total,
    allTotal: rows.length,
    page,
    pageSize,
    pageCount,
    hasPrev: page > 1,
    hasNext: page < pageCount,
    sort,
    filters: { q, kind, topic, onlyUsed },
    counts: { total: countsAll.total, anchors: countsAll.anchors, knowledge: countsAll.knowledge, used: countsAll.used, topics: countsAll.topics.length },
    topics: countsAll.topics,
    cards,
    warnings,
  }
}

// 图书馆首页只摆少量入口：新近入馆、最近用过、全部主题计数；不铺全量卡片。
export function readLibraryOverview(root, cfg, { now = new Date() } = {}) {
  const { rows, warnings } = libraryRows(root, cfg, now)
  const counts = libraryCounts(rows)
  const recent = [...rows].sort(recentFirst).slice(0, 6).map(cardSummary)
  const recentlyUsed = rows
    .filter((row) => row.used > 0)
    .sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')) || b.used - a.used || recentFirst(a, b))
    .slice(0, 6)
    .map(cardSummary)
  return {
    generatedAt: now.toISOString(),
    counts: { total: counts.total, anchors: counts.anchors, knowledge: counts.knowledge, used: counts.used, topics: counts.topics.length },
    topics: counts.topics,
    recent,
    recentlyUsed,
    warnings,
  }
}

// 点开某一张时才读取并返回完整正文与元数据。
export function readLibraryCard(root, cfg, id, { now = new Date() } = {}) {
  const key = String(id ?? '').trim()
  if (!key) throw new Error('缺少要查看的卡片 id。')
  const { rows, warnings } = libraryRows(root, cfg, now)
  const card = rows.find((row) => row.id === key)
  if (!card) throw new Error(`没有找到这张卡：${key}`)
  return { card, warnings }
}

// 星图与时间线共用的一份极简地图投影：只有构图需要的小字段，不搬运正文全文。
// 这是只读视图，不改任何账本；点开星点后仍由 readLibraryCard 按需取完整卡片。
export function readLibraryMap(root, cfg, { now = new Date() } = {}) {
  const { rows, warnings } = libraryRows(root, cfg, now)
  const counts = libraryCounts(rows)
  const cards = rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    excerpt: row.body ? plainExcerpt(row.body, 72) : '',
    topic: row.topic,
    weight: row.weight,
    tone: row.tone,
    clues: row.clues.slice(0, 4),
    createdAt: row.createdAt,
    exemptFlag: row.exemptFlag,
    shown: row.shown,
    used: row.used,
    lastUsedAt: row.lastUsedAt,
  }))
  return {
    generatedAt: now.toISOString(),
    counts: { total: counts.total, anchors: counts.anchors, knowledge: counts.knowledge, used: counts.used, topics: counts.topics.length },
    topics: counts.topics,
    cards,
    warnings,
  }
}

function plainExcerpt(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}

export function readInbox(root) {
  const all = listAllCandidates(root)
  const pending = all.filter((c) => c.status === 'candidate').sort((a, b) => (Number(b.emotionalPeak === true) - Number(a.emotionalPeak === true)) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
  const recent = all.filter((c) => c.status !== 'candidate').sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))).slice(0, 12)
  let history = []
  try { history = listConsolidationLog(root, { limit: 12 }) } catch { history = [] }
  return { pending, recent, history }
}

export function readPending(root, now = new Date()) {
  const all = listAllPending(root).map((p) => pendingView(p, now))
  const open = all.filter((p) => p.status === 'open' && p.intentState !== 'void')
  const closed = all.filter((p) => p.status === 'closed')
  return {
    open,
    closed,
    counts: { all: all.length, open: open.length, closed: closed.length },
  }
}

function gapState(root, cfg, state, now = new Date()) {
  if (cfg.autoOrganize === false) return { enabled: false, eligibleAt: null, reason: '自动整理已关闭，不会自动复核' }
  const gap = Number(cfg.reviewGapHours)
  if (!Number.isFinite(gap) || gap <= 0) return { enabled: false, eligibleAt: null, reason: '间隔复核已关闭（阈值 0）' }
  let cands = 0
  try { cands = pendingReviewCandidates(root).length } catch { cands = 0 }
  if (cands === 0) return { enabled: true, eligibleAt: null, reason: '当前没有待复核候选，无需唤醒' }
  const last = state?.lastConversationAt ? new Date(state.lastConversationAt) : null
  if (!last || !Number.isFinite(last.getTime())) return { enabled: true, eligibleAt: null, reason: '还没有对话基线，本轮不会唤醒' }
  if (state.lastGapWakeAt && state.lastGapWakeForConversationAt === state.lastConversationAt) {
    return { enabled: true, eligibleAt: null, alreadyWoke: true, reason: '这一段沉默已经提醒过；下次真人说话后重新计时', lastWakeAt: state.lastGapWakeAt }
  }
  const eta = new Date(last.getTime() + gap * 3600000)
  return {
    enabled: true,
    eligibleAt: eta.toISOString(),
    alreadyWoke: false,
    ready: eta.getTime() <= now.getTime(),
    reason: eta.getTime() <= now.getTime() ? '已到间隔；DSH 在运行且主对话可用时，下一次每分钟检查会唤醒' : `若一直沉默，最早在 ${eta.toISOString()} 可唤醒（需要 DSH 正在运行）`,
  }
}

export function readSettings(root, baseCfg) {
  const report = configReport(baseCfg, root)
  return {
    ...report,
    rows: report.rows.map((row) => ({ ...row, group: CONFIG_GROUPS[row.key] || 'advanced' })),
    tones: [...TONES],
  }
}

export function readStatus({ root, baseCfg, cfg, live = {}, events = [], startupInfo = null, now = new Date() }) {
  const mf = manifest(root)
  const summary = storeSummary(root)
  const library = cardLibrarySummary(root)
  let state = null
  try { state = loadAutoState(root) } catch { state = null }
  const reviewCandidates = pendingReviewCandidates(root)
  const open = openPendingCards(root)
  const report = configReport(baseCfg, root)
  return {
    schemaVersion: mf.schemaVersion,
    expectedSchemaVersion: SCHEMA_VERSION,
    dataRoot: root,
    counts: {
      anchors: library.anchors, knowledge: library.knowledge, active: library.active,
      candidates: summary.candidates, candidatesOpen: summary.candidatesOpen,
      pendingReview: reviewCandidates.length, pendingOpen: open.length,
      collects: summary.collects, collectsQueued: summary.collectsQueued,
      journalDays: summary.journalDays,
    },
    config: {
      path: report.configPath,
      overrides: report.overrides,
      effective: report.effective,
    },
    automation: {
      autoOrganize: cfg.autoOrganize !== false,
      autoRecall: cfg.autoRecall !== false,
      eveningHour: cfg.eveningHour,
      reviewGapHours: Number(cfg.reviewGapHours),
      recallTopK: cfg.recallTopK,
      lastAutoRecallAt: live.lastAutoRecallAt || null,
      lastAutoRecallHits: live.lastAutoRecallHits ?? null,
      lastRoutineAt: live.lastRoutineAt || null,
      lastRoutineActions: live.lastRoutineActions || [],
      lastError: live.lastError || state?.lastError || null,
      state,
      gap: gapState(root, cfg, state, now),
      // 持久记录里可能已有几十条；界面回看最近 30 条（新的在前），重启后仍在。
      events: (events || []).slice(-30).reverse(),
    },
    startup: startupInfo,
  }
}

function simplifyMatch(item, extra = {}) {
  return {
    card: publicCard(item.card),
    hits: item.hits || [],
    relevance: item.relevance ?? 0,
    score: item.score || null,
    ...extra,
  }
}

function dryRunKeywordResult(r, query, now, { engine = 'keyword', warnings = r.warnings, vectorError } = {}) {
  const d = r.diagnostics
  return {
    query,
    previewedAt: now.toISOString(),
    readOnly: true,
    engine,
    ...(vectorError ? { vectorError } : {}),
    clues: r.clues,
    topK: r.topK,
    activeCount: r.activeCount,
    matchedCount: r.matchedCount,
    warnings,
    rule: {
      strict: d.strict,
      clueLimit: d.clueLimit,
      minRelevance: d.minRelevance,
      cutoff: d.cutoff,
      bestRelevance: d.bestRelevance,
      cooldownMinutes: d.cooldownMinutes,
      exemptQuota: d.exemptQuota,
      topicQuota: d.topicQuota,
    },
    counts: d.counts,
    note: d.note || '',
    evaluated: Array.isArray(r.clues) && r.clues.length > 0,
    top: r.top.map((it, i) => simplifyMatch(it, { finalRank: i + 1, selected: true })),
    ranked: d.ranked.map((it) => simplifyMatch(it, { rank: it.rank, selected: it.selected, skipped: it.skipped })),
    unmatched: (d.unmatched || []).map((card) => simplifyMatch({ card }, { reason: 'unmatched' })),
    belowCutoff: d.belowCutoff.map((it) => simplifyMatch(it, { reason: 'below-cutoff' })),
    cooledDown: d.cooledDown.map((it) => simplifyMatch(it, { reason: 'cooldown', lastShownAt: it.lastShownAt })),
    quotaSkipped: d.quotaSkipped.map((it) => simplifyMatch(it, { reason: it.reason })),
  }
}

// 回忆测试台：按当前配置的召回引擎只读试跑，只算不写。
// 线上默认已切向量语义时，这里不能再拿关键词排序冒充“自动召回会想起什么”。
export async function dryRunRecall(root, cfg, { text = '', now = new Date() } = {}) {
  const query = String(text ?? '').trim()
  if (!query) throw new Error('先写一句想试的话，再预演。')
  if (query.length > 2000) throw new Error('这句话太长了（最多 2000 字），挑短一点的试试。')
  if (cfg.recallEngine === 'vector') {
    try {
      const r = await recallVector(root, {
        text: query, cfg, now, topK: cfg.recallTopK,
        cooldownMinutes: Number(cfg.recallCooldownMinutes) || 0, quotas: true, diagnostics: true,
      })
      const d = r.diagnostics || {}
      const v = r.vector || {}
      const minSim = Number.isFinite(Number(v.minSimilarity)) ? Number(v.minSimilarity) : 0.45
      return {
        query,
        previewedAt: now.toISOString(),
        readOnly: true,
        engine: 'vector',
        vector: v,
        clues: r.clues,
        topK: r.topK,
        activeCount: r.activeCount,
        matchedCount: r.matchedCount,
        warnings: r.warnings || [],
        rule: {
          strict: false,
          clueLimit: Number(cfg.recallClueLimit) || 8,
          minRelevance: minSim,
          cutoff: r.matchedCount > 0 ? minSim : null,
          bestRelevance: v.bestSimilarity ?? null,
          cooldownMinutes: Number(cfg.recallCooldownMinutes) || 0,
          exemptQuota: Number(cfg.recallExemptQuota),
          topicQuota: Number(cfg.recallTopicQuota),
        },
        counts: d.counts,
        note: '',
        evaluated: r.activeCount > 0,
        top: r.top.map((it, i) => simplifyMatch(it, { finalRank: i + 1, selected: true })),
        ranked: (d.ranked || []).map((it) => simplifyMatch(it, { rank: it.rank, selected: it.selected, skipped: it.skipped })),
        unmatched: [],
        belowCutoff: (d.belowCutoff || []).map((it) => simplifyMatch(it, { reason: 'below-similarity' })),
        cooledDown: (d.cooledDown || []).map((it) => simplifyMatch(it, { reason: 'cooldown', lastShownAt: it.lastShownAt })),
        quotaSkipped: (d.quotaSkipped || []).map((it) => simplifyMatch(it, { reason: it.reason })),
      }
    } catch (e) {
      if (cfg.vectorFallback === 'off') throw e
      // 线上 recallSmart 在向量异常时会回退关键词；预演也照同样路径走，但绝不记 shown。
      const r = rankCards(root, {
        text: query, cfg, now, topK: cfg.recallTopK, requireClues: true,
        cooldownMinutes: Number(cfg.recallCooldownMinutes) || 0, quotas: true, diagnostics: true,
      })
      return dryRunKeywordResult(r, query, now, {
        engine: 'keyword-fallback',
        vectorError: e.message,
        warnings: [...(r.warnings || []), '向量召回失败，已回退关键词：' + e.message],
      })
    }
  }
  const r = rankCards(root, {
    text: query, cfg, now, topK: cfg.recallTopK, requireClues: true,
    cooldownMinutes: Number(cfg.recallCooldownMinutes) || 0, quotas: true, diagnostics: true,
  })
  return dryRunKeywordResult(r, query, now)
}

export { errorText }

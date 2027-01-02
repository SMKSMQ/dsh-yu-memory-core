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
import { readModeContext, resolveReadableCards, modeContextDiagnostics } from './mode-read.js'
import { resolveStyle } from './mode-style.js'
import { readNoteStyleRows, foldNoteStyleRows, decoratePendingNote } from './note-style.js'

const CONFIG_GROUPS = Object.freeze({
  autoOrganize: 'control', autoRecall: 'control', reviewGapHours: 'control', eveningHour: 'control', journalRetainDays: 'control',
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
    sourceTitle: card.sourceTitle !== undefined ? card.sourceTitle : card.title,
    sourceBody: card.sourceBody !== undefined ? card.sourceBody : card.body,
    clues: Array.isArray(card.clues) ? card.clues : [],
    createdAt: card.createdAt || '',
    exemptFlag: !!card.exemptFlag,
    exemptReason: card.exemptReason || (card.exempt && card.exempt !== 'none' ? String(card.exempt) : ''),
    supersedes: card.supersedes || '',
    ...(card.modeBucket ? {
      modeBucket: card.modeBucket,
      styleStatus: card.styleStatus || 'original',
      styleFallback: !!card.styleFallback,
      styleVersion: card.styleVersion || 0,
      styleId: card.styleId || null,
      ...(card.styleNote ? { styleNote: card.styleNote } : {}),
    } : {}),
    ...(card.modeStyles ? { variants: card.modeStyles } : {}),
  }
}

function modeStyleVariants(root, card, mctx) {
  const out = {}
  for (const m of ['companion', 'work']) {
    let st
    try {
      st = mctx.styleError
        ? { status: 'fallback', applied: false, record: null, latest: null, styleVersion: 0, styleId: null, note: '文风账无法读取，原文兜底' }
        : resolveStyle(root, card, m, { folded: mctx.styleFolded })
    } catch (e) {
      st = { status: 'fallback', applied: false, record: null, latest: null, styleVersion: 0, styleId: null, note: errorText(e) }
    }
    const rec = st.latest || null
    const eff = st.record || null
    out[m] = {
      status: st.status || 'original',
      applied: !!st.applied,
      styleFallback: !st.applied,
      styleVersion: st.styleVersion || 0,
      styleId: st.styleId || null,
      ...(st.note ? { note: st.note } : {}),
      ...(st.staleReason ? { note: st.staleReason } : {}),
      ...(st.staleReason && st.note ? { staleReason: st.staleReason } : {}),
      latest: rec ? {
        id: rec.id, status: rec.status, styleVersion: rec.styleVersion,
        title: rec.title || '', body: rec.body || '',
        editor: rec.editor || '', reason: rec.reason || '', at: rec.at || '', sourceSha: rec.sourceSha || '',
      } : null,
      ...(eff && st.applied ? { effective: { title: eff.title || card.title || '', body: eff.body || card.body || '', styleVersion: eff.styleVersion, id: eff.id, at: eff.at || '' } } : {}),
      ...(!st.applied && st.status === 'stale' && st.effective ? {
        staleVersion: {
          id: st.effective.id, styleVersion: st.effective.styleVersion,
          title: st.effective.title || '', body: st.effective.body || '',
          editor: st.effective.editor || '', reason: st.effective.reason || '', at: st.effective.at || '',
        },
      } : {}),
    }
  }
  return out
}

function normalizeLibraryView(view) {
  const v = String(view ?? '').trim()
  return ['companion', 'work', 'shared'].includes(v) ? v : null
}

function libraryRows(root, cfg, now, { mode = null, view = null } = {}) {
  const loaded = loadCards(root)
  const rawView = normalizeLibraryView(view)
  const requestedMode = mode && ['companion', 'work'].includes(String(mode)) ? String(mode) : null
  // 模式就是记忆核心的取用边界：陪伴模式只开放陪伴/共享视图；工作模式只开放工作/共享视图。
// 工作模式在召回层仍可按 D4 读到陪伴原文，但界面/图书馆/星图不提供陪伴卡视图。
  if (requestedMode === 'work' && rawView === 'companion') throw new Error('工作模式不能查看陪伴记忆视图。')
  if (requestedMode === 'companion' && rawView === 'work') throw new Error('陪伴模式不能查看工作记忆视图。')
  const v = rawView || requestedMode || null
  // 视图决定读哪一面的口吻：共享视图借 work 上下文读取两套版本；工作视图只列 W+S，陪伴视图列 P+S。
  const readMode = v === 'shared' || v === 'work' ? 'work' : (v === 'companion' ? 'companion' : requestedMode)
  const mctx = readModeContext(root, readMode)
  // MODE-2：传入 mode 时陪伴视图只给陪伴+共享卡，工作视图按工作口吻取共享/工作卡；不传 mode 保持旧全量。
  // MODE-3：共享视图只列归属为 shared 的卡，并带上陪伴/工作两套口吻版本；原文保持 raw。
  let cards = v === 'shared'
    ? (mctx.enabled ? loaded.cards.filter((c) => mctx.bucketOf(c.id) === 'shared') : []).map((c) => ({
      ...c,
      modeBucket: 'shared',
      styleStatus: 'shared',
      styleFallback: false,
      styleVersion: 0,
      styleId: null,
      modeStyles: modeStyleVariants(root, c, mctx),
    }))
    : resolveReadableCards(root, loaded.cards, { ctx: mctx })
  if (v === 'work') cards = cards.filter((c) => c.modeBucket === 'work' || c.modeBucket === 'shared')
  else if (v === 'companion') cards = cards.filter((c) => c.modeBucket === 'companion' || c.modeBucket === 'shared')
  const warnings = loaded.warnings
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
  return { rows, warnings, mode: requestedMode || mctx.mode, view: v, modeEnabled: mctx.enabled, modeDiagnostics: modeContextDiagnostics(mctx) }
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
    ...(row.modeBucket ? {
      modeBucket: row.modeBucket,
      styleStatus: row.styleStatus,
      styleFallback: row.styleFallback,
      styleVersion: row.styleVersion,
    } : {}),
    ...(row.variants ? {
      styles: {
        companion: { status: row.variants.companion.status, applied: row.variants.companion.applied, styleVersion: row.variants.companion.styleVersion },
        work: { status: row.variants.work.status, applied: row.variants.work.applied, styleVersion: row.variants.work.styleVersion },
      },
    } : {}),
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
  const { rows, warnings, mode, view, modeEnabled, modeDiagnostics } = libraryRows(root, cfg, now, { mode: options.mode, view: options.view })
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
    ...(view ? { view } : {}),
    ...(modeEnabled ? { mode, modeEnabled, modeInfo: modeDiagnostics } : {}),
  }
}

// 图书馆首页只摆少量入口：新近入馆、最近用过、全部主题计数；不铺全量卡片。
export function readLibraryOverview(root, cfg, { now = new Date(), mode = null, view = null } = {}) {
  const { rows, warnings, mode: resolvedMode, view: resolvedView, modeEnabled, modeDiagnostics } = libraryRows(root, cfg, now, { mode, view })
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
    ...(resolvedView ? { view: resolvedView } : {}),
    ...(modeEnabled ? { mode: resolvedMode, modeEnabled, modeInfo: modeDiagnostics } : {}),
  }
}

// 点开某一张时才读取并返回完整正文与元数据。
export function readLibraryCard(root, cfg, id, { now = new Date(), mode = null, view = null } = {}) {
  const key = String(id ?? '').trim()
  if (!key) throw new Error('缺少要查看的卡片 id。')
  const { rows, warnings, mode: resolvedMode, view: resolvedView, modeEnabled, modeDiagnostics } = libraryRows(root, cfg, now, { mode, view })
  const card = rows.find((row) => row.id === key)
  if (!card) throw new Error(resolvedView === 'shared' ? `共享视图里没有这张卡：${key}` : `没有找到这张卡：${key}`)
  if (card.modeBucket && card.modeBucket !== 'shared' && !card.variants) {
    const raw = loadCards(root).cards.find((c) => c.id === key)
    const readMode = resolvedView === 'work' || resolvedMode === 'work' ? 'work' : 'companion'
    const mctx = readModeContext(root, readMode)
    if (raw && mctx.enabled) card.variants = modeStyleVariants(root, raw, mctx)
  }
  return { card, warnings, ...(resolvedView ? { view: resolvedView } : {}), ...(modeEnabled ? { mode: resolvedMode, modeEnabled, modeInfo: modeDiagnostics } : {}) }
}

// 星图用的一份极简地图投影：只有构图需要的小字段，不搬运正文全文。
// 这是只读视图，不改任何账本；点开星点后仍由 readLibraryCard 按需取完整卡片。
export function readLibraryMap(root, cfg, { now = new Date(), mode = null, view = null } = {}) {
  const { rows, warnings, mode: resolvedMode, view: resolvedView, modeEnabled, modeDiagnostics } = libraryRows(root, cfg, now, { mode, view })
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
    ...(row.modeBucket ? { modeBucket: row.modeBucket, styleStatus: row.styleStatus, styleFallback: row.styleFallback } : {}),
  }))
  return {
    generatedAt: now.toISOString(),
    counts: { total: counts.total, anchors: counts.anchors, knowledge: counts.knowledge, used: counts.used, topics: counts.topics.length },
    topics: counts.topics,
    cards,
    warnings,
    ...(resolvedView ? { view: resolvedView } : {}),
    ...(modeEnabled ? { mode: resolvedMode, modeEnabled, modeInfo: modeDiagnostics } : {}),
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

export function readPending(root, now = new Date(), { mode = null } = {}) {
  let folded = null; let styleWarning = null
  if (mode === 'companion' || mode === 'work') {
    try { folded = foldNoteStyleRows(readNoteStyleRows(root)) } catch (e) { folded = null; styleWarning = '挂念文风账读取失败，当前原文兜底：' + errorText(e) }
  }
  const all = listAllPending(root).map((p) => pendingView(p, now)).map((p) => (folded ? decoratePendingNote(root, p, mode, folded) : p))
  const open = all.filter((p) => p.status === 'open' && p.intentState !== 'void')
  const closed = all.filter((p) => p.status === 'closed')
  return {
    open,
    closed,
    counts: { all: all.length, open: open.length, closed: closed.length },
    ...(styleWarning ? { styleWarning } : {}),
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
      journalRetainDays: Number(cfg.journalRetainDays),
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
    ...(r.mode ? { mode: r.mode } : {}),
    ...(r.modeFilterOff ? { modeFilterOff: true } : {}),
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
export async function dryRunRecall(root, cfg, { text = '', now = new Date(), mode = null } = {}) {
  const query = String(text ?? '').trim()
  if (!query) throw new Error('先写一句想试的话，再预演。')
  if (query.length > 2000) throw new Error('这句话太长了（最多 2000 字），挑短一点的试试。')
  if (cfg.recallEngine === 'vector') {
    try {
      const r = await recallVector(root, {
        text: query, cfg, now, topK: cfg.recallTopK,
        cooldownMinutes: Number(cfg.recallCooldownMinutes) || 0, quotas: true, diagnostics: true,
        mode,
      })
      const d = r.diagnostics || {}
      const v = r.vector || {}
      const minSim = Number.isFinite(Number(v.minSimilarity)) ? Number(v.minSimilarity) : 0.45
      return {
        query,
        previewedAt: now.toISOString(),
        readOnly: true,
        engine: 'vector',
        ...(r.mode ? { mode: r.mode } : {}),
        ...(r.modeFilterOff ? { modeFilterOff: true } : {}),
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
        mode,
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
    mode,
  })
  return dryRunKeywordResult(r, query, now)
}

export { errorText }

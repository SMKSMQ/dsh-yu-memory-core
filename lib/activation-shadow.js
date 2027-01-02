// ACT-1 记忆激活影子日志（只追加、只读，不改召回、不改卡片原文、不改权重）。
// 每次召回记一条 recall：当轮候选、最终注入的卡；每次 memory_mark_used 新记一张记一条 use：
// 把「实际用上」对回本回合的召回记录，分成注入过才用上 / 进过候选但没排进注入 / 没召回。
// 「召回了没用」只能在下一轮（下一回合）开始后离线看：没记账不等于真的没用。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { appendJsonl, readJsonl, resolveInRoot } from './boundary.js'

export const SHADOW_DIR = 'logs/activation-shadow'
export const SHADOW_STATUS = Object.freeze({
  USED_INJECTED: 'used_injected',
  USED_RANKED_NOT_INJECTED: 'used_ranked_not_injected',
  USED_NOT_RECALLED: 'used_not_recalled',
})

export const SHADOW_STATUS_LABEL = Object.freeze({
  used_injected: '注入过，后来被用到',
  used_ranked_not_injected: '进过候选，但没排进注入（排太低或被配额挡下）',
  used_not_recalled: '这轮候选里没有它（没召回）',
})

const DAY_MS = 86400000

function isoAt(now) {
  if (typeof now === 'string') {
    const t = new Date(now)
    if (!Number.isFinite(t.getTime())) throw new Error('now 不是有效时间')
    return t.toISOString()
  }
  const t = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(t.getTime())) throw new Error('now 不是有效时间')
  return t.toISOString()
}

function dayKeyOf(iso) {
  return String(iso).slice(0, 10)
}

function round4(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null
}

function shortQuery(q, n = 500) {
  const s = String(q ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n) + '…' : s
}

// 把一次召回结果压成影子事件。候选来自 diagnostics.ranked；没开诊断时退回 top。
export function recordRecallShadow(root, { source = 'auto', agentId = null, query = '', r, now = new Date(), mode = null } = {}) {
  if (!r || typeof r !== 'object') throw new Error('召回结果 r 必填')
  const at = isoAt(now)
  const top = Array.isArray(r.top) ? r.top : []
  const injected = top.map((it, i) => {
    const c = it && it.card ? it.card : it
    return {
      id: String(c && c.id ? c.id : ''),
      rank: i + 1,
      relevance: round4(it && (it.relevance ?? it.sim)),
      title: c && c.title ? String(c.title).slice(0, 80) : '',
    }
  })
  const pickedIds = new Set(injected.map((x) => x.id))
  const diag = r.diagnostics && typeof r.diagnostics === 'object' ? r.diagnostics : null
  const ranked = Array.isArray(diag && diag.ranked) ? diag.ranked : []
  let candidates = ranked.map((it, i) => {
    const c = it && it.card ? it.card : it
    const id = String(c && c.id ? c.id : '')
    return {
      id,
      rank: Number.isInteger(it && it.rank) ? it.rank : i + 1,
      relevance: round4(it && (it.relevance ?? it.sim)),
      selected: pickedIds.has(id) || !!(it && it.selected),
      skipped: it && it.skipped != null ? it.skipped : (pickedIds.has(id) ? null : 'outside-selection'),
    }
  })
  // 理论上 ranked 已含 top；若没有诊断数据，用 top 兜底并补齐缺的注入项。
  for (const x of injected) {
    if (!candidates.some((c) => c.id === x.id)) {
      candidates.push({ id: x.id, rank: x.rank, relevance: x.relevance, selected: true, skipped: null })
    }
  }
  candidates = candidates.filter((c) => c.id)
  const ev = {
    id: randomUUID(),
    type: 'recall',
    at,
    source: source === 'manual' ? 'manual' : 'auto',
    agentId: agentId ? String(agentId) : null,
    query: shortQuery(query),
    engine: r.engine || 'keyword',
    topK: Number.isInteger(r.topK) ? r.topK : injected.length,
    injected,
    candidates,
    counts: diag && diag.counts && typeof diag.counts === 'object' ? { ...diag.counts } : { selected: injected.length },
  }
  // MODE-2：仅新事件带模式标签；旧事件无 mode 字段，口径保持原样。
  if (mode === 'companion' || mode === 'work') ev.mode = mode
  if (r.vector && typeof r.vector.contextUsed === 'boolean') ev.contextUsed = r.vector.contextUsed
  if (r.vector && r.vector.rerank && typeof r.vector.rerank.applied === 'boolean') ev.rerankApplied = r.vector.rerank.applied
  appendJsonl(root, `${SHADOW_DIR}/${dayKeyOf(at)}.jsonl`, ev)
  return ev
}

// 读最近 days 个 UTC 日（从 now 所在日往前数）的影子日志；文件按日追加，坏行跳过。
export function readShadowEvents(root, { days = 7, now = new Date() } = {}) {
  const at = isoAt(now)
  const n = Math.max(1, Math.min(365, Number.isFinite(Number(days)) ? Math.floor(Number(days)) : 7))
  const end = Date.parse(at)
  const wanted = new Set()
  for (let i = 0; i < n; i++) wanted.add(new Date(end - i * DAY_MS).toISOString().slice(0, 10))
  const dir = resolveInRoot(root, SHADOW_DIR)
  if (!fs.existsSync(dir)) return []
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && wanted.has(f.slice(0, 10))).sort()
  const rows = []
  let order = 0
  for (const f of files) {
    for (const ev of readJsonl(root, `${SHADOW_DIR}/${f}`)) {
      if (!ev || typeof ev !== 'object') continue
      rows.push({ ev, order: order++ })
    }
  }
  rows.sort((a, b) => {
    const ta = Date.parse(a.ev.at || '')
    const tb = Date.parse(b.ev.at || '')
    const va = Number.isFinite(ta) ? ta : 0
    const vb = Number.isFinite(tb) ? tb : 0
    return va - vb || a.order - b.order
  })
  return rows.map((x) => x.ev)
}

// 找一次 memory_mark_used 所属的召回范围：
// - 同一会话（agentId === conversationId）最近一次自动召回，加上它之后、记账之前的主动召回；
// - 会话 id 对不上时，若近 10 分钟只有一个会话在自动召回，就借用它（兼容旧的人工 conversationId）；
// - 没自动召回时，退回近 30 分钟没有会话标识的主动召回。
function scopeForUse(recalls, { conversationId, nowMs }) {
  const conv = String(conversationId || '').trim()
  const usable = recalls.filter((e) => {
    const t = Date.parse(e.at || '')
    return Number.isFinite(t) && t <= nowMs + 1000
  })
  let autoIdx = -1
  for (let i = 0; i < usable.length; i++) {
    if (usable[i].source === 'auto' && usable[i].agentId === conv) autoIdx = i
  }
  let matchedBy = 'agent'
  if (autoIdx < 0) {
    const recent = usable.map((e, i) => ({ e, i })).filter(({ e }) => e.source === 'auto' && nowMs - Date.parse(e.at) <= 10 * 60 * 1000)
    const agents = new Set(recent.map(({ e }) => e.agentId).filter(Boolean))
    if (agents.size === 1 && recent.length) {
      autoIdx = recent[recent.length - 1].i
      matchedBy = 'recent-agent'
    }
  }
  if (autoIdx >= 0) {
    const auto = usable[autoIdx]
    const anchorMs = Date.parse(auto.at)
    const scope = []
    for (let i = autoIdx; i < usable.length; i++) {
      const e = usable[i]
      if (i === autoIdx) { scope.push(e); continue }
      if (e.source !== 'manual') continue
      const et = Date.parse(e.at)
      if (et < anchorMs - 1000) continue
      if (!e.agentId || e.agentId === conv || (matchedBy === 'recent-agent' && e.agentId === auto.agentId)) scope.push(e)
    }
    return { scope, matchedBy, autoEventId: auto.id }
  }
  const manual = usable.filter((e) => e.source === 'manual' && nowMs - Date.parse(e.at) <= 30 * 60 * 1000 && (!e.agentId || e.agentId === conv))
  return { scope: manual, matchedBy: manual.length ? 'manual-window' : 'none', autoEventId: null }
}

// 给一张「刚被 memory_mark_used 记成用上」的卡写影子事件，并判定它属于哪一类。
export function recordUseShadow(root, { cardId, conversationId, now = new Date(), mode = null } = {}) {
  const id = String(cardId || '').trim()
  const conv = String(conversationId || '').trim()
  if (!id) throw new Error('cardId 必填')
  if (!conv) throw new Error('conversationId 必填')
  const at = isoAt(now)
  const nowMs = Date.parse(at)
  // 跨零点/跨日也找得到上一回合：多读两天。
  const events = readShadowEvents(root, { days: 4, now: at })
  const recalls = events.filter((e) => e.type === 'recall')
  const { scope, matchedBy, autoEventId } = scopeForUse(recalls, { conversationId: conv, nowMs })
  const injectedEvents = scope.filter((e) => (Array.isArray(e.injected) ? e.injected : []).some((x) => x && x.id === id))
  const candidateEvents = scope.filter((e) => (Array.isArray(e.candidates) ? e.candidates : []).some((x) => x && x.id === id))
  let status = SHADOW_STATUS.USED_NOT_RECALLED
  if (injectedEvents.length) status = SHADOW_STATUS.USED_INJECTED
  else if (candidateEvents.length) status = SHADOW_STATUS.USED_RANKED_NOT_INJECTED
  let rank = null
  for (const e of candidateEvents) {
    const c = (e.candidates || []).find((x) => x && x.id === id)
    if (c && Number.isFinite(Number(c.rank))) { rank = Number(c.rank); break }
  }
  const ev = {
    id: randomUUID(),
    type: 'use',
    at,
    cardId: id,
    conversationId: conv,
    status,
    matchedBy,
    autoEventId,
    injectedEventIds: injectedEvents.map((e) => e.id),
    candidateEventIds: candidateEvents.map((e) => e.id),
    scopeEventIds: scope.map((e) => e.id),
    ...(rank === null ? {} : { rank }),
  }
  if (mode === 'companion' || mode === 'work') ev.mode = mode
  appendJsonl(root, `${SHADOW_DIR}/${dayKeyOf(at)}.jsonl`, ev)
  return ev
}

// 只读汇总：给工具与复盘用。不写盘、不改任何账。
export function summarizeShadow(root, { days = 7, now = new Date(), recent = 12 } = {}) {
  const events = readShadowEvents(root, { days, now })
  const recalls = events.filter((e) => e.type === 'recall')
  const uses = events.filter((e) => e.type === 'use')
  const usedByRecall = new Map()
  for (const u of uses) {
    for (const rid of Array.isArray(u.injectedEventIds) ? u.injectedEventIds : []) {
      if (!usedByRecall.has(rid)) usedByRecall.set(rid, new Set())
      usedByRecall.get(rid).add(u.cardId)
    }
  }
  const lastAutoByAgent = new Map()
  for (const r of recalls) {
    if (r.source === 'auto') lastAutoByAgent.set(r.agentId, r.id)
  }
  const outcomes = { used: 0, notMarkedClosed: 0, pendingOpen: 0 }
  let injectedTotal = 0
  for (const r of recalls) {
    const isAuto = r.source === 'auto'
    const open = isAuto && lastAutoByAgent.get(r.agentId) === r.id
    for (const x of Array.isArray(r.injected) ? r.injected : []) {
      injectedTotal += 1
      const used = usedByRecall.get(r.id) && usedByRecall.get(r.id).has(x.id)
      if (used) outcomes.used += 1
      else if (!isAuto) continue
      else if (open) outcomes.pendingOpen += 1
      else outcomes.notMarkedClosed += 1
    }
  }
  const statusCounts = {
    used_injected: 0,
    used_ranked_not_injected: 0,
    used_not_recalled: 0,
  }
  for (const u of uses) if (statusCounts[u.status] != null) statusCounts[u.status] += 1
  return {
    days: Math.max(1, Math.min(365, Number.isFinite(Number(days)) ? Math.floor(Number(days)) : 7)),
    recalls: recalls.length,
    autoRecalls: recalls.filter((e) => e.source === 'auto').length,
    manualRecalls: recalls.filter((e) => e.source === 'manual').length,
    injectedTotal,
    uses: uses.length,
    statusCounts,
    outcomes,
    recentUses: uses.slice(-Math.max(1, Math.min(50, Number(recent) || 12))),
    recentRecalls: recalls.slice(-Math.max(1, Math.min(50, Number(recent) || 12))),
  }
}

export function formatShadowReport(root, { days = 7, now = new Date(), recent = 8 } = {}) {
  const s = summarizeShadow(root, { days, now, recent })
  const lines = [
    `记忆激活影子日志（近 ${s.days} 天；ACT-1 只追加、只读，不改召回和卡片）：`,
    `记录：召回 ${s.recalls} 次（自动 ${s.autoRecalls} / 主动 ${s.manualRecalls}）｜注入卡次 ${s.injectedTotal}｜用到记账 ${s.uses} 张次`,
  ]
  if (s.recalls === 0 && s.uses === 0) {
    lines.push('还没有影子记录。等下一次召回/记账后就有了。')
    return lines.join('\n')
  }
  lines.push(
    '用到分类：' + [
      `注入过才用上 ${s.statusCounts.used_injected}`,
      `进过候选但没排进注入 ${s.statusCounts.used_ranked_not_injected}`,
      `没召回 ${s.statusCounts.used_not_recalled}`,
    ].join('｜'),
  )
  lines.push(
    `自动注入后的去向：已用上 ${s.outcomes.used}｜已翻篇回合未见用到记账 ${s.outcomes.notMarkedClosed}｜当前回合待定 ${s.outcomes.pendingOpen}（没记账不等于没用）`,
  )
  if (s.recentUses.length) {
    lines.push('最近用到分类：')
    for (const u of s.recentUses) {
      const label = SHADOW_STATUS_LABEL[u.status] || u.status
      const extra = u.status === 'used_ranked_not_injected' && u.rank ? `（候选第 ${u.rank}）` : ''
      lines.push(`- ${u.cardId}｜${label}${extra}｜${u.conversationId}`)
    }
  }
  return lines.join('\n')
}

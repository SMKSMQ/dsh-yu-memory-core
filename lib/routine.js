// 强制自动化（Step 8）：把「该发生的整理与召回」变成插件按时间/钩子自动执行的动作。
// 原则：机械动作全自动（初筛登记、超期降权、每日权重刷新、自动召回注入、提醒）；
// 判断动作仍留给模型（转正定 weight/tone/主题、是否真的用上、挂念是否了结）。
// 只动当前记忆库 D:\yu-memory-beta（或配置的 root），不碰数据根之外。

import { randomUUID } from 'node:crypto'
import { PATHS, dayStamp, DEFAULT_CONFIG } from './contract.js'
import { readJson, writeJsonAtomic } from './boundary.js'
import { initialReview, initialReviewForDay, lastInitialReview, demoteStale } from './consolidate.js'
import { listAllCandidates, listJournalDays, readJournal } from './capture.js'
import { listAllPending, pendingView } from './pending.js'
import { recall, loadCards } from './retrieve.js'
import { recallSmart } from './vector-index.js'
import { buildWeightLedger } from './maintain.js'
import { pruneExpiredJournal } from './journal-retention.js'
import { recordRecallShadow } from './activation-shadow.js'
import { recordEvidenceShadow } from './evidence-shadow.js'
import { buildRecallQuery } from './rerank.js'
import { buildRecentStateHint, isRecentStateTopicSwitch } from './wm1.js'
import { readModeContext, resolveReadableCards } from './mode-read.js'
import { ensureSessionMode, getSessionMode, buildModePrompt, sessionIdsOf, modeLabel } from './mode-state.js'
import { buildCompanionStylePrompt } from './mode-companion-style.js'
import { extractTextBlocks, recordConversationTurn } from './mode-turns.js'

export const AUTOMATION_STATE = 'logs/automation-state.json'

function dayFromIso(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(iso || ''))
  return m ? m[1] : dayStamp(new Date(iso))
}
function prevDay(day) {
  const d = new Date(`${day}T12:00:00`)
  d.setDate(d.getDate() - 1)
  return dayStamp(d)
}

export function defaultAutoState() {
  return {
    version: 1,
    lastEveningDay: null,
    lastMaintenanceDay: null,
    lastConversationAt: null,              // 最近一次真人主动来找我的时间（间隔复核的钟摆从这里算）
    lastGapWakeAt: null,                   // 最近一次因对话间隔够久而自动拉起复核的时间
    lastGapWakeForConversationAt: null,    // 已提醒过的那段沉默的起点，防止同一段沉默反复唤醒
    lastRunAt: null,
    lastError: null,
  }
}

export function loadAutoState(root) {
  let doc = null
  try { doc = readJson(root, AUTOMATION_STATE, null) } catch { doc = null }
  const st = { ...defaultAutoState(), ...(doc && typeof doc === 'object' ? doc : {}) }
  delete st.lastMorningWakeDay // 旧版“早安提醒”的字段，已退役
  if (!st.lastEveningDay) {
    try {
      const last = lastInitialReview(root)
      if (last && last.forDay) st.lastEveningDay = last.forDay
    } catch { /* 初次装载：读不到日志就从 null 开始 */ }
  }
  return st
}

export function saveAutoState(root, state) {
  writeJsonAtomic(root, AUTOMATION_STATE, state)
  return state
}

export function pendingReviewCandidates(root) {
  return listAllCandidates(root)
    .filter((c) => c.status === 'candidate')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
}

export function reviewGapHours(cfg = {}) {
  const n = Number(cfg.reviewGapHours ?? DEFAULT_CONFIG.reviewGapHours)
  return Number.isFinite(n) && n > 0 ? n : null
}

function formatElapsed(ms) {
  const mins = Math.max(0, Math.floor(ms / 60000))
  const days = Math.floor(mins / 1440)
  const hours = Math.floor((mins % 1440) / 60)
  const rest = mins % 60
  if (days > 0) return `${days} 天${hours ? ` ${hours} 小时` : ''}${rest ? ` ${rest} 分钟` : ''}`
  if (hours > 0) return `${hours} 小时${rest ? ` ${rest} 分钟` : ''}`
  return `${rest} 分钟`
}

// 没有基线时（首次安装/旧版升级）从当下开始计时，绝不在第一刻就误唤醒。
export function ensureConversationBaseline(root, { now = new Date() } = {}) {
  const state = loadAutoState(root)
  if (!state.lastConversationAt || !Number.isFinite(Date.parse(state.lastConversationAt))) {
    state.lastConversationAt = now.toISOString()
    saveAutoState(root, state)
  }
  return state.lastConversationAt
}

function gapReviewText(cands, { gapHours, elapsedMs }) {
  const shown = cands.slice(0, 6).map((c) => `- ${c.id}｜${c.title}（${dayFromIso(c.createdAt)}）`).join('\n')
  return [
    '【记忆核心 · 间隔复核提醒（自动）】',
    `距上次对话已经过了 ${formatElapsed(elapsedMs)}，超过设定的 ${gapHours} 小时间隔；有 ${cands.length} 张候选卡等着复核（最早起于 ${dayFromIso(cands[0].createdAt)}）：`,
    shown,
    cands.length > 6 ? `…还有 ${cands.length - 6} 张，用 memory_candidates status=candidate 看全。` : '',
    '这段沉默的自动整理可能已由插件模型先行转正一部分候选（它们不再出现在 status=candidate 里）；请用 memory_candidates 看剩余候选并核对自动结果。剩余候选按巩固流程处理：值得留的用 memory_promote 定 weight/tone/主题 转正，并在转正时由你自行判断归属 bucket（companion/work/shared；只有确属授权共享类别才填 shared 并给 shareCategory）；不值得留或过期未选的按降权区规则处理；拿不准的保留不转。自动归属有误时用 memory_mode_auto 的 reclassify 纠正。做完用一两句话告诉用户结果即可。',
  ].filter(Boolean).join('\n')
}

export function openPendingCards(root, now = new Date()) {
  return listAllPending(root).filter((p) => p.status === 'open').map((p) => pendingView(p, now)).filter((p) => p.intentState !== 'void')
}

/* ------------------------------------------------ 8.1 机械整理（定时/启动自动跑） ---- */

function dayHasMaterial(root, day) {
  const journal = readJournal(root, day)
  if (journal !== null) return { ok: true, reason: '有当天小账本' }
  const all = listAllCandidates(root)
  const todays = all.filter((c) => c.status === 'candidate' && dayFromIso(c.createdAt) === day)
  const carried = all.filter((c) => c.status === 'candidate' && dayFromIso(c.createdAt) < day)
  if (todays.length > 0) return { ok: true, reason: `有 ${todays.length} 张当天候选` }
  if (carried.length > 0) return { ok: true, reason: `有 ${carried.length} 张跨日待定候选` }
  return { ok: false, reason: '当天没有小账本/候选' }
}

// 手动「立即初筛」（供前端按钮调用）：只登记当天已有原料，不调模型、不转正、不删卡、不触发召回。
// 幂等：同一天已有初筛/补做日志就直接返回旧记录；没有原料就什么都不写，等以后有原料再说。
export function screenNow(root, { now = new Date() } = {}) {
  const today = dayStamp(now)
  const existing = initialReviewForDay(root, today)
  if (existing) {
    return {
      screened: false,
      alreadyScreened: true,
      skipped: false,
      forDay: today,
      nominations: (existing.nominations || []).length,
      carriedOver: (existing.carriedOver || []).length,
      logId: existing.id || null,
      logAt: existing.at || null,
      action: existing.action || null,
      message: `今天（${today}）已经初筛登记过，没有重复追加日志。`,
    }
  }
  const mat = dayHasMaterial(root, today)
  if (!mat.ok) {
    return {
      screened: false,
      alreadyScreened: false,
      skipped: true,
      forDay: today,
      nominations: 0,
      carriedOver: 0,
      reason: mat.reason,
      message: '今天还没有可初筛的原料，未写日志。',
    }
  }
  const r = initialReview(root, { day: today, now })
  return {
    screened: true,
    alreadyScreened: false,
    skipped: false,
    forDay: r.forDay,
    nominations: r.nominations.length,
    carriedOver: r.carriedOver.length,
    journalFound: r.journalFound,
    logId: r.log.id,
    logAt: r.log.at,
    action: r.log.action,
    message: `初筛登记完成：提名 ${r.nominations.length} 张当天候选，带过 ${r.carriedOver.length} 张往期候选；只登记，不转正。`,
  }
}

// 机械动作：补做昨天遗漏的初筛 → 今晚到点跑当天初筛 → 每日一次超期降权 + 权重刷新。
// 不转正、不写长期卡、不删任何东西；可由定时器与插件加载反复调用（幂等）。
export function runAutoMaintenance(root, cfg = {}, { now = new Date() } = {}) {
  if (cfg.autoOrganize === false) return { skipped: true, reason: 'autoOrganize 已关闭', actions: [] }
  const state = loadAutoState(root)
  const today = dayStamp(now)
  const minutes = now.getHours() * 60 + now.getMinutes()
  const actions = []
  let wakeHint = ''

  // 补做昨天遗漏（只补前一天，不翻旧账）
  const yday = prevDay(today)
  if ((!state.lastEveningDay || state.lastEveningDay < yday) && state.lastEveningDay !== yday) {
    const mat = dayHasMaterial(root, yday)
    if (mat.ok && !initialReviewForDay(root, yday)) {
      const r = initialReview(root, { day: yday, now })
      actions.push({ type: 'morning-catchup', forDay: r.forDay, nominations: r.nominations.length, carriedOver: r.carriedOver.length })
    }
    if (!state.lastEveningDay || state.lastEveningDay < yday) state.lastEveningDay = yday
  }

  // 今晚到点自动初筛
  const eveningMin = Number(cfg.eveningHour ?? 22) * 60 + 30
  if (minutes >= eveningMin && state.lastEveningDay !== today) {
    const existing = initialReviewForDay(root, today)
    if (!existing) {
      const mat = dayHasMaterial(root, today)
      if (mat.ok) {
        const r = initialReview(root, { day: today, now })
        actions.push({ type: 'evening-screen', forDay: r.forDay, nominations: r.nominations.length, carriedOver: r.carriedOver.length, journalFound: r.journalFound })
      } else {
        actions.push({ type: 'evening-screen-skipped', forDay: today, reason: mat.reason })
      }
    }
    state.lastEveningDay = today
  }

  // 每日一次：超期候选降权沉底 + 刷新权重账本（只增快照/派生文件）
  if (state.lastMaintenanceDay !== today || state.lastError) {
    const dr = demoteStale(root, { now, demoteDays: cfg.demoteDays })
    let ledger = null
    let maintenanceOk = true
    try { ledger = buildWeightLedger(root, { now, cfg }) } catch (e) {
      maintenanceOk = false
      state.lastError = { at: now.toISOString(), message: 'buildWeightLedger: ' + e.message }
    }
    actions.push({ type: 'daily-maintenance', demoted: dr.demoted.length, ledger: !!ledger })
    // 只有成功才记为今天已维护，并把上一次持久化的失败状态清掉；
    // 失败留到下一分钟重试（降权本身幂等，已沉底的候选不会重复追加），恢复后健康状态也自然恢复。
    if (maintenanceOk) {
      state.lastMaintenanceDay = today
      state.lastError = null
    }
  }

  // 小账本留存：超过保留天数（默认 7 天，含今天）的日期先完成初筛登记，再清理原文。
  // 候选、长期卡、挂念和文风账本不受影响；失败只记录 action，不阻断其它自动维护。
  const retention = pruneExpiredJournal(root, { now, retainDays: cfg.journalRetainDays ?? 7 })
  if (retention.removed.length > 0 || retention.errors.length > 0) {
    actions.push({
      type: 'journal-retention', removed: retention.removed.length, removedDays: retention.removed,
      screenedNow: retention.plans.filter((p) => p.screenedNow).length, errors: retention.errors.length,
      cutoffDay: retention.cutoffDay, retainDays: retention.retainDays,
    })
  }

  state.lastRunAt = now.toISOString()
  saveAutoState(root, state)

  const cands = pendingReviewCandidates(root).length
  const open = openPendingCards(root).length
  if (cands > 0) wakeHint = `还有 ${cands} 张候选卡待复核`
  return { skipped: false, actions, state, counts: { candidates: cands, pendingOpen: open }, wakeHint }
}

/* ------------------------------------------------ 8.2 间隔复核提醒（沉默够久自动拉起） ---- */

export function makeAutoUserMessage(text, { kind = 'yu-memory-core', form = 'notice', summary = '记忆核心自动提醒' } = {}) {
  const s = String(summary || '').slice(0, 120)
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind, form, summary: s },
    content: [{ type: 'text', text: String(text) }],
  }
}

// 距上一次真人消息超过 reviewGapHours（默认 6 小时；不设上限，沉默多久都算）且有未复核候选时，
// 自动发一条用户消息拉起复核回合。同一段沉默只唤醒一次；他回来开口后，钟摆从新消息重新计时。
export function maybeGapWake(agent, root, cfg = {}, { now = new Date() } = {}) {
  if (!agent || cfg.autoOrganize === false) return { woke: false, reason: 'autoOrganize 关闭或无 agent' }
  const origin = agent.session && agent.session.header ? agent.session.header.origin : undefined
  if (origin === 'subagent') return { woke: false, reason: '子代理不唤醒' }
  const gapHours = reviewGapHours(cfg)
  if (gapHours === null) return { woke: false, reason: '间隔复核已关闭' }
  const state = loadAutoState(root)
  if (!state.lastConversationAt || !Number.isFinite(Date.parse(state.lastConversationAt))) {
    state.lastConversationAt = now.toISOString()
    saveAutoState(root, state)
    return { woke: false, reason: '首次记录对话基线，不唤醒', gapHours }
  }
  const elapsedMs = now.getTime() - Date.parse(state.lastConversationAt)
  if (!(elapsedMs > gapHours * 3600000)) return { woke: false, reason: '对话间隔还没超过阈值', gapHours, elapsedMs }
  if (state.lastGapWakeForConversationAt === state.lastConversationAt) return { woke: false, reason: '这段间隔已经提醒过', gapHours, elapsedMs }
  const cands = pendingReviewCandidates(root)
  if (cands.length === 0) return { woke: false, reason: '没有待复核候选', gapHours, elapsedMs }
  const msg = makeAutoUserMessage(gapReviewText(cands, { gapHours, elapsedMs }), {
    form: 'gap-review', summary: `间隔复核：${cands.length} 张候选卡待复核`,
  })
  agent.followup(msg)
  state.lastGapWakeAt = now.toISOString()
  state.lastGapWakeForConversationAt = state.lastConversationAt
  saveAutoState(root, state)
  return { woke: true, count: cands.length, messageId: msg.id, gapHours, elapsedMs }
}

// 真人来消息时调用：先看这段沉默是否已经长到该复核、且定时器还没赶上（例如刚开机就开口），
// 是则返回一条可直接并入本轮 pre-step 的复核提醒；然后把计时钟摆拨到这条新消息。
export function recordConversationAndMaybeGapNotice(root, cfg = {}, { now = new Date() } = {}) {
  const state = loadAutoState(root)
  const gapHours = reviewGapHours(cfg)
  const previous = state.lastConversationAt
  const previousMs = previous ? Date.parse(previous) : NaN
  const nowMs = now.getTime()
  let notice = null
  let gapMs = null
  let count = 0
  if (cfg.autoOrganize !== false && gapHours !== null && Number.isFinite(previousMs)
      && nowMs - previousMs > gapHours * 3600000 && state.lastGapWakeForConversationAt !== previous) {
    const cands = pendingReviewCandidates(root)
    if (cands.length > 0) {
      gapMs = nowMs - previousMs
      count = cands.length
      notice = makeAutoUserMessage(gapReviewText(cands, { gapHours, elapsedMs: gapMs }), {
        form: 'gap-review', summary: `间隔复核：${cands.length} 张候选卡待复核`,
      })
      state.lastGapWakeAt = now.toISOString()
      state.lastGapWakeForConversationAt = previous
    }
  }
  state.lastConversationAt = now.toISOString()
  saveAutoState(root, state)
  return { notice, gapHours, elapsedMs: gapMs, count }
}

/* ------------------------------------------------ 8.3 自动预召回（每轮注入上下文） ---- */

function snip(s, n = 80) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

// PM-1 薄版：自动注入里显式标状态；已提过的一次性挂念不再标“可提”，避免重复催。
function pendingAutoLine(p) {
  let state = p.stateLabel || ''
  if (p.intentState === 'ready') {
    if (p.reminderDue) state = p.reminded ? `可提（新时点到了）` : '可提'
    else if (p.reminded) state = '可提（已提过，等回应）'
  }
  return `- ${p.id}｜${snip(p.title, 30)}｜${state}｜起于 ${p.openedAt}${p.matched ? '｜命中当前线索' : ''}`
}

// 每轮正式回复前，按当前用户消息自动检索长期卡并生成一段上下文注入。
// 只读 + 记 shown（光被看到不记 used）；真正用上仍由模型调用 memory_mark_used。
export function buildAutoRecallContext(root, cfg = {}, text, { now = new Date(), onResult, mode = null } = {}) {
  const t = String(text ?? '').trim()
  if (!t) return null
  const cooldown = Number.isFinite(Number(cfg.recallCooldownMinutes)) ? Math.max(0, Number(cfg.recallCooldownMinutes)) : 30
  const r = recall(root, { text: t, topK: cfg.recallTopK, cfg, now, requireClues: true, cooldownMinutes: cooldown, quotas: true, expandTasks: true, mode, ...(typeof onResult === 'function' ? { diagnostics: true } : {}) })
  // ACT-1 影子：只在调用方给了观察回调时才开诊断；默认入参与返回完全不变。
  if (typeof onResult === 'function') { try { onResult(r, { text: t }) } catch { /* 影子读失败不影响召回 */ } }
  if (r.top.length === 0 && r.pendingOpenTotal === 0) return null
  const lines = [
    '【记忆核心 · 自动召回（插件注入，不用回复本条）】',
    `当前线索：${r.clues.length ? r.clues.join('、') : '（无）'}${r.mode ? ` ｜ 模式：${modeLabel(r.mode)}` : ''} ｜ 命中 ${r.matchedCount} / 长期卡 ${r.activeCount} 张，自动取前 ${r.top.length} 张（已过滤停用词、同主题合并、${cooldown > 0 ? `${cooldown} 分钟内不重复推` : '不冷却'}）`,
  ]
  if (r.pendingOpenTotal > 0) {
    lines.push(`挂念账 open ${r.pendingOpenTotal} 条（先翻一眼，别忘了）：`)
    for (const p of r.pendingOpen.slice(0, 8)) lines.push(pendingAutoLine(p))
    if (r.pendingOpenTotal > 8) lines.push(`…还有 ${r.pendingOpenTotal - 8} 条（用 memory_pending_list 看全）`)
  }
  if (r.top.length > 0) {
    lines.push('相关长期卡片（只是候选，不替你决定；要看全文用 memory_recall；写进回答或决定后才用 memory_mark_used 记账，光看不记）：')
    for (const it of r.top) {
      const c = it.card
      const kind = c.kind === 'anchor' ? '锚点' : '知识'
      lines.push(`- [${kind}] ${c.id}｜${snip(c.title, 32)}｜w${c.weight}${c.exemptFlag ? '｜豁免' : ''}｜综合 ${it.score.total}${it.hits.length ? `｜命中:${it.hits.join('、')}` : ''}`)
    }
  } else {
    lines.push('没有召回相关的长期卡片；没想起来就直说，不要编。')
  }
  return lines.join('\n')
}

// 运行时异步版：recallEngine=vector 走本地语义索引；关键词模式与旧版完全一致。
export async function buildAutoRecallContextSmart(root, cfg = {}, text, { now = new Date(), context, onResult, mode = null } = {}) {
  const t = String(text ?? '').trim()
  if (!t) return null
  if (cfg.recallEngine !== 'vector') {
    // 关键词模式保持旧行为：只对指代词触发的问句拼上紧邻的上一条真人消息。
    const prev = Array.isArray(context) ? String(context[context.length - 1] ?? '').trim() : String(context ?? '').trim()
    return buildAutoRecallContext(root, cfg, prev && FOLLOWUP_RE.test(t) ? `${prev}\n${t}` : t, { now, onResult, mode })
  }
  const cooldown = Number.isFinite(Number(cfg.recallCooldownMinutes)) ? Math.max(0, Number(cfg.recallCooldownMinutes)) : 30
  const r = await recallSmart(root, { text: t, context, topK: cfg.recallTopK, cfg, now, requireClues: true, cooldownMinutes: cooldown, quotas: true, expandTasks: true, mode, ...(typeof onResult === 'function' ? { diagnostics: true } : {}) })
  if (typeof onResult === 'function') { try { onResult(r, { text: t, context }) } catch { /* 影子读失败不影响召回 */ } }
  if (r.top.length === 0 && r.pendingOpenTotal === 0) return null
  const lines = [
    '【记忆核心 · 自动召回（插件注入，不用回复本条）】',
    `当前线索：${r.clues.length ? r.clues.join('、') : '（无）'}${r.mode ? ` ｜ 模式：${modeLabel(r.mode)}` : ''} ｜ 命中 ${r.matchedCount} / 长期卡 ${r.activeCount} 张，自动取前 ${r.top.length} 张（${r.engine === 'vector' ? '本地向量语义' : '关键词'}，${cooldown > 0 ? `${cooldown} 分钟内不重复推` : '不冷却'}）`,
  ]
  if (r.pendingOpenTotal > 0) {
    lines.push(`挂念账 open ${r.pendingOpenTotal} 条（先翻一眼，别忘了）：`)
    for (const p of r.pendingOpen.slice(0, 8)) lines.push(pendingAutoLine(p))
    if (r.pendingOpenTotal > 8) lines.push(`…还有 ${r.pendingOpenTotal - 8} 条（用 memory_pending_list 看全）`)
  } else lines.push('挂念账 open 0 条。')
  if (r.top.length) {
    lines.push('相关长期卡片（只是候选，不替你决定；要看全文用 memory_recall；写进回答或决定后才用 memory_mark_used 记账）：')
    r.top.forEach((it, i) => {
      const c = it.card
      lines.push(`- ${i + 1}. [${c.kind === 'anchor' ? '锚点' : '知识'}] ${c.id}｜${String(c.title).slice(0, 60)}｜相关度 ${(it.relevance * 100).toFixed(1)}%`)
      if (c.clues?.length) lines.push(`  线索：${c.clues.slice(0, 6).join('、')}`)
    })
  } else lines.push('没有召回相关的长期卡片；没想起来就直说，不要编。')
  return lines.join('\n')
}

// 开工速览：新会话的第一条真人消息只带一份馆藏目录，不是全文、不改账本。
// 自动词表再聪明也猜不到“画个自画像”该用千问；先把馆里有哪些知识/重要锚点/主题摆出来，
// 由模型看到具体任务时主动 memory_recall。只给标题与主题名，不进正文，也不会每轮重复占上下文。
export function buildSessionOverview(root, cfg = {}, { now = new Date(), mode = null } = {}) {
  try {
    const loaded = loadCards(root)
    const mctx = readModeContext(root, mode)
    // MODE-2：开工速览同样先按模式过滤/取文风，陪伴模式不列任何工作卡。
    const cards = resolveReadableCards(root, loaded.cards, { ctx: mctx })
    if (!cards.length) return null
    const knowledge = cards.filter((c) => c.kind === 'knowledge')
      .slice().sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh'))
    const topAnchors = cards.filter((c) => c.kind === 'anchor')
      .slice().sort((a, b) => (Number(b.weight) - Number(a.weight))
        || Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0)
        || String(a.id).localeCompare(String(b.id)))
      .slice(0, 5)
    const topics = new Map()
    for (const c of cards) {
      const t = String(c.topic || '').trim() || '未分主题'
      topics.set(t, (topics.get(t) || 0) + 1)
    }
    const topicList = [...topics.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
    const lines = [
      `【记忆核心 · 开工速览（${dayStamp(now)}${mctx.enabled ? `，${modeLabel(mctx.mode)}` : ''}，新会话首次）】`,
      '这只是馆藏目录：只列标题和主题，不是正文，也不是自动召回结果。要用哪张，按标题里的词或话题调用 memory_recall 取全文；真正用上再 memory_mark_used。',
    ]
    if (knowledge.length) {
      lines.push(`知识卡 ${knowledge.length} 张（全列）：`)
      for (const c of knowledge) lines.push(`- ${snip(c.title, 80)}`)
    }
    if (topAnchors.length) {
      lines.push('高权重锚点 top5：')
      for (const c of topAnchors) lines.push(`- ${snip(c.title, 80)}（w${c.weight}）`)
    }
    if (topicList.length) lines.push(`主题目录（${topicList.length} 个，按卡数）：${topicList.map(([t, n]) => `${t}(${n})`).join('、')}`)
    lines.push('开工提醒：遇到具体任务（画图、选工具、写文件、查资料等动手前），先想想这里有没有相关经验；自动召回没命中或只给了标题、拿不准，就主动用 memory_recall 查，别凭印象编。')
    return lines.join('\n')
  } catch {
    return null
  }
}

// 指代词触发：用户说「这个/那个/它/继续/详细说说…」时，把上一条真实用户消息拼进来再检索
export const FOLLOWUP_RE = /(这个|那个|它|它们|继续|接着|上面|前面|刚才|刚刚|详细说说|细说|展开|具体说|再说说|多说|这块|这点|这条|这里|那里|那个问题|这个方案|这个方法|这件事|那件事)/

/* ------------------------------------------------ 8.4 动态提醒（贴进上下文） ---- */

export function buildAutoReminder(root, cfg = {}, { now = new Date() } = {}) {
  try {
    const cands = pendingReviewCandidates(root)
    const open = openPendingCards(root)
    if (cands.length === 0 && open.length === 0) return ''
    const state = loadAutoState(root)
    const bits = []
    if (cands.length > 0) {
      const titles = cands.slice(0, 4).map((c) => `「${snip(c.title, 16)}」`).join('、')
      bits.push(`待复核候选 ${cands.length} 张（最早起于 ${dayFromIso(cands[0].createdAt)}；${titles}${cands.length > 4 ? '…' : ''}）`)
    }
    if (open.length > 0) bits.push(`挂念账 open ${open.length} 条（${snip(open[0].title, 20)}…）`)
    const tail = cands.length > 0
      ? '：合适的时候复核——值得留的 memory_promote 转正，过期的自动降权；距上次对话超过设定的间隔后，插件也会自动唤起一次复核。'
      : '：了结时用 memory_pending_close 回写结果。'
    return `【记忆核心 · 自动提醒（${dayStamp(now)}）】${bits.join('；')}${tail}`
  } catch {
    return ''
  }
}

/* ------------------------------------------------ 8.5 插件钩子装配 ---- */

export function installAutoHooks(ctx, getCfg, { onEvent, clock = () => new Date(), onIdleConsolidate = null } = {}) {
  const live = { lastAutoRecallAt: null, lastAutoRecallHits: 0, lastAutoRecallSession: null, lastRoutineAt: null, lastRoutineActions: [], lastError: null }
  const notify = (e) => { try { if (typeof onEvent === 'function') onEvent(e) } catch { /* 忽略上报失败 */ } }

  // 最近几轮真人原话（按会话存，只留最近 3 句）；指代/承接问句的向量召回靠它补上下文。
  const recentUserTexts = new Map()
  // MODE-2 阶段5：按会话攒一个回合的正文（真实用户消息 + 最后一条模型正文），turn/end 时落侧挂账本。
  const turnDrafts = new Map()
  const overviewCheckedAgents = new WeakSet()
  const overviewCheckedIds = new Set()

  // 只给真正的新会话第一轮发开工速览。有历史能力（deriveMessages/ownEvents）的会话用它判定，
  // 升级加载/重载进老会话、第二轮以后都不会重复；拿不到历史时才退回本次运行的内存标记。
  const isFirstRealTurn = (agent) => {
    const objectAgent = agent && typeof agent === 'object'
    const agentId = agent && agent.id ? String(agent.id) : null
    if (objectAgent && overviewCheckedAgents.has(agent)) return false
    if (!objectAgent && agentId && overviewCheckedIds.has(agentId)) return false
    let known = false
    let hasPriorRealUser = false
    try {
      const session = objectAgent ? agent.session : null
      if (session && typeof session.deriveMessages === 'function') {
        const history = session.deriveMessages()
        if (Array.isArray(history)) {
          known = true
          hasPriorRealUser = history.some((m) => m && m.role === 'user' && m.source && m.source.kind === 'user')
        }
      }
      if (!known && session && typeof session.ownEvents === 'function') {
        const events = session.ownEvents()
        if (Array.isArray(events)) {
          known = true
          hasPriorRealUser = events.some((e) => e && e.type === 'user/message' && e.data && e.data.source && e.data.source.kind === 'user')
        }
      }
    } catch { /* 读不到历史就当本次运行的新会话，用内存标记兜底 */ }
    if (objectAgent) overviewCheckedAgents.add(agent)
    else if (agentId) overviewCheckedIds.add(agentId)
    return known ? !hasPriorRealUser : true
  }

  // 8.2/8.3 每轮正式用户消息进来时：先给沉默钟摆重新计时（若沉默已够久就顺手复核），再自动召回注入
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!decision || decision.kind === 'reject') return decision
      try {
        const cfg = getCfg()
        if (!payload || !payload.agent || payload.signal?.aborted) return decision
        const origin = payload.agent.session?.header?.origin
        if (origin === 'subagent') return decision
        const msgs = Array.isArray(decision.messages) ? decision.messages : []
        const userMsgs = msgs.filter((m) => m && m.role === 'user' && m.source && m.source.kind === 'user')
        if (userMsgs.length === 0) return decision
        const now = clock()
        const extras = []
        // 定时器可能还没来得及跑、或者刚开机他就立刻开口了：在更新钟摆前补一次间隔判断
        const conversation = recordConversationAndMaybeGapNotice(cfg.root, cfg, { now })
        if (conversation.notice) {
          extras.push(conversation.notice)
          notify({ type: 'gap-wake', mode: 'pre-step', count: conversation.count, gapHours: conversation.gapHours, elapsedMs: conversation.elapsedMs })
        }
        const text = userMsgs.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text).join('\n').trim()
        const agentId = payload.agent.id || null
        // MODE-2：每轮先确保会话已有宿主绑定的模式；账本读坏就跳过一切自动记忆注入（绝不无模式召回造成陪伴侧泄漏）。
        let sessionMode = null
        if (agentId) {
          const ids = sessionIdsOf(payload.agent)
          const bound = ensureSessionMode(cfg.root, agentId, {
            parentSessionId: ids.parentSessionId || null,
            source: 'pre-step',
            at: now,
          })
          sessionMode = bound.mode
        }
        const history = agentId ? (recentUserTexts.get(agentId) || []) : []
        if (agentId && text) recentUserTexts.set(agentId, [...history, text].slice(-3))
        if (cfg.autoRecall !== false && agentId) {
          const isOpeningTurn = isFirstRealTurn(payload.agent)
          if (isOpeningTurn) {
            const overview = buildSessionOverview(cfg.root, cfg, { now, mode: sessionMode })
            if (overview) {
              live.lastAutoRecallAt = now.toISOString()
              live.lastAutoRecallSession = agentId
              notify({ type: 'auto-recall', mode: 'overview', text: overview, agentId: live.lastAutoRecallSession, hits: 0 })
              extras.push(makeAutoUserMessage(overview, { form: 'overview', summary: '新会话开工速览' }))
            }
          }
          if (text) {
            let recallHits = 0
            const onResult = (r) => {
              recallHits = Array.isArray(r.top) ? r.top.length : 0
              recordRecallShadow(cfg.root, { source: 'auto', agentId, query: text, r, now, mode: r.mode || sessionMode })
              // REF-1 证据/拒答影子：只在向量召回上用冻结 v4 规则记“会放行/会拒答”，不改注入。
              if (r && r.engine === 'vector') {
                const evidenceQuery = buildRecallQuery(text, history.slice(-3))
                recordEvidenceShadow(cfg.root, { source: 'auto', agentId, query: evidenceQuery, r, now, mode: r.mode || sessionMode })
              }
            }
            const recallText = await buildAutoRecallContextSmart(cfg.root, cfg, text, { now, context: history.slice(-3), onResult, mode: sessionMode })
            if (recallText) {
              live.lastAutoRecallAt = now.toISOString()
              live.lastAutoRecallHits = recallHits
              live.lastAutoRecallSession = payload.agent.id || null
              notify({ type: 'auto-recall', text: recallText, agentId: live.lastAutoRecallSession, hits: live.lastAutoRecallHits })
              extras.push(makeAutoUserMessage(recallText, { form: 'recall', summary: '自动召回长期记忆' }))
            }
            // WM-1 近期状态层：只在开场或话题切换时作语境提示；指代/承接问句不算切换，
            // 同一话题不每轮重复灌。只读 state/wm1.jsonl，过期/未生效的不注入、不冒充现在。
            try {
              const prevText = history.length ? String(history[history.length - 1] ?? '').trim() : ''
              const switched = !prevText || (!FOLLOWUP_RE.test(text) && isRecentStateTopicSwitch(prevText, text))
              if (isOpeningTurn || switched) {
                const stateHint = buildRecentStateHint(cfg.root, { now })
                if (stateHint) extras.push(makeAutoUserMessage(stateHint, { form: 'wm1-recent-state', summary: '近期状态提示（WM-1）' }))
              }
            } catch { /* 近期状态层出错不影响正常召回与对话 */ }
          }
        }
        if (extras.length === 0) return decision
        return { ...decision, messages: [...msgs, ...extras] }
      } catch (e) {
        live.lastError = { at: new Date().toISOString(), message: 'pre-step: ' + e.message }
        return decision
      }
    }, { prepend: true })

    // 8.1/8.2 agent 创建时也看一眼：如果上一段沉默已经够久且有待复核候选，就拉起复核
    ctx.on('agent/created', (payload) => {
      try {
        const agent = payload && payload.agent
        if (!agent) return
        const cfg = getCfg()
        const r = maybeGapWake(agent, cfg.root, cfg, { now: clock() })
        if (r && r.woke) notify({ type: 'gap-wake', mode: 'agent-created', ...r })
      } catch (e) {
        live.lastError = { at: new Date().toISOString(), message: 'gap-wake: ' + e.message }
      }
    })

    // MODE-2 阶段5：对话正文语料采集（只增侧挂台账，不改会话/卡片/召回）。
    // 只收真实用户与模型正文；注入消息（召回/提醒）、reasoning、tool-call 都不进语料；
    // 非 completed 的回合（中断/出错/转 fork）不记，免得半截话污染语料；模式未知或账本读坏就跳过（fail-closed）。
    ctx.on('session/event', (session, event) => {
      try {
        if (!session || !event || typeof event !== 'object') return
        const sid = session.id ? String(session.id) : ''
        if (!sid) return
        const origin = session.header && typeof session.header === 'object' ? session.header.origin : undefined
        if (origin === 'subagent' || origin === 'side' || origin === 'rewind') return
        const type = event.type
        if (type === 'turn/start') {
          const turn = event.data && Number.isInteger(event.data.turn) ? event.data.turn : null
          turnDrafts.set(sid, { turn, users: [], assistant: null })
          return
        }
        const draft = turnDrafts.get(sid)
        if (!draft) return
        if (type === 'user/message') {
          const m = event.data
          if (!m || m.role !== 'user' || !m.source || m.source.kind !== 'user') return
          const text = extractTextBlocks(m)
          if (text) draft.users.push({ seq: event.seq, text })
        } else if (type === 'assistant/message') {
          const m = event.data && event.data.message
          if (!m || m.role !== 'assistant' || !m.source || m.source.kind !== 'model') return
          const text = extractTextBlocks(m)
          if (text) draft.assistant = { seq: event.seq, text }
        } else if (type === 'turn/end') {
          turnDrafts.delete(sid)
          const kind = event.data && event.data.reason && event.data.reason.kind
          if (kind !== 'completed') return
          if (!draft.users.length || !draft.assistant) return
          const cfg = getCfg()
          const bound = getSessionMode(cfg.root, sid)
          if (!bound) return
          const turn = Number.isInteger(draft.turn) ? draft.turn : (event.data && Number.isInteger(event.data.turn) ? event.data.turn : null)
          recordConversationTurn(cfg.root, {
            sessionId: sid,
            mode: bound.mode,
            turn,
            at: clock(),
            userText: draft.users.map((u) => u.text).join('\n\n'),
            userSeqs: draft.users.map((u) => u.seq).filter((n) => Number.isInteger(n)),
            assistantText: draft.assistant.text,
            assistantSeq: Number.isInteger(draft.assistant.seq) ? draft.assistant.seq : null,
            turnEndReason: kind,
          })
        }
      } catch (e) {
        live.lastError = { at: new Date().toISOString(), message: 'corpus-turns: ' + e.message }
      }
    })
  }

  // 8.4 动态提醒：每次组装系统上下文时按当前待办生成（没有待办就为空）
  if (getCfg().recallHook !== false && ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'yu-memory-core:recall-first',
      order: 350,
      text: [
        '【记忆核心 · 召回规则】',
        '1. 每次回话前，插件会自动按你当前的话/图片检索长期记忆（自动召回）；新会话第一轮还会附一份开工速览（知识卡标题、高权重锚点、主题目录）。这些只是索引和候选，不是全文；遇到具体任务或要选工具、方法、写文件前，先想想馆里有没有相关经验，自动召回没命中或只给了标题，就主动调用 memory_recall（锚点+知识）查全文。不要凭印象编。',
        '2. 自动召回会按当前配置的召回方式（本地向量语义，或关键词线索与综合分）取出相关卡片给你看，只列 id/标题/相关度（向量模式）或 id/标题/分数/命中词（关键词模式），不替你决定；要看全文用 memory_recall；没召回相关卡片就直说没想起来。',
        '3. 只有真正把某张卡写进回答或决定时，才调用 memory_mark_used 记一次用上（传 cardId 与当前 conversationId）；同一回合确实用上多张时可用 cardIds 一次批量记（最多 20 张）。同一对话同一张卡只记一次，光被召回不算用上。',
        '4. 记得把当时没说完、想跟进的事用 memory_pending_add 记进挂念账（open）；挂了不等于随时能提——时点/状态/证据用 memory_pending_update 管，真提了用 memory_pending_remind 记，了结用 memory_pending_close 回写结果与证据，不再跟的用 memory_pending_void 作废；召回时会自动带出 open 挂念及状态。',
        '5. 整理流程：插件每晚到点自动做初筛登记与超期降权；短期记忆转长期（候选→长期卡）的自动固化发生在对话沉默超过设定间隔（默认 6 小时）后的自动整理任务里：由模型逐条判断转正/保留，转正复用 memory_promote 写卡并自动归属，不会一出现候选就立即转正，也不必等用户逐张点头。AI 在收工/复核时也可直接调用 memory_promote 或 memory_auto_consolidate；用户主要起纠正作用（改归属用 memory_mode_auto 的 reclassify，改卡/降权按相应工具来）。归类（陪伴/工作/共享）由 AI 根据内容与授权策略自主判断，用户只负责纠正。',
        '6. 随插件带着一份《给 AI 的记忆核心使用规约》。第一次接管记忆、准备写入或拿不准工具边界时，调用只读的 memory_guide 翻看；用户和当前明确指令永远优先于旧卡。',
        '7. 小账本照日常习惯来用：碰到想给今天留个印的事——他的近况、心情、工作或生活里的进展、说好的约定、你们一起经历的小事或做成的事——就用 memory_journal 记一两句真实发生的（日常聊天 source 用 chat）。不是每条消息都记，也不必非等大事；查资料、随口瞎扯一般不单独记，真有想留的再顺手带一笔。有新进展或换了话题可再添一条，但别逐句转录，别为每条消息多开一次工具回合。它只是当天轻记录，不等于长期卡。',
        '8. 工作记忆在收尾时留一手：任务做完、踩坑修好、被纠正、验收通过，或用户说“以后记住这个做法”时，若这次真有下次还能用的教训，就用 memory_lesson 提名一条工作教训候选（知识卡胚子）——写清通用规则、何时适用/不适用、真实出处或验证经过。普通的“干完了、查到了”、空话套话和流水账不记；它先进候选，随后由自动固化判断是否进知识馆，用户可纠正。没有真教训就跳过，别为记事多开无谓的工具回合。',
      ].join('\n'),
      interpolate: false,
      retirement: '记忆核心召回规则已随插件停用，不再要求先召回。',
    })
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: 'yu-memory-core:auto-reminder',
      order: 351,
      required: true,
      interpolate: false,
      text: (assembly) => {
        try {
          const cfg = getCfg()
          const parts = []
          // 模式规矩独立于 recallHook 与召回规则：context 始终注册，随会话绑定注入；即使召回规则关掉也生效。
          try {
            const ids = sessionIdsOf(assembly && assembly.session ? { session: assembly.session } : {})
            if (ids.sessionId) {
              const bound = ensureSessionMode(cfg.root, ids.sessionId, {
                parentSessionId: ids.parentSessionId || null,
                source: 'prompt',
                at: clock(),
              })
              parts.push(buildModePrompt(bound.mode))
              const style = buildCompanionStylePrompt(bound.mode, cfg.root)
              if (style) parts.push(style)
            }
          } catch (e) {
            live.lastError = { at: new Date().toISOString(), message: 'mode-prompt: ' + e.message }
            parts.push('【记忆核心 · 模式状态不可读】当前会话的模式账本无法读取，请不要依赖长期记忆作答，并如实告诉阿晟需要检查模式账本。')
          }
          try {
            const rem = buildAutoReminder(cfg.root, cfg, { now: new Date() })
            if (rem) parts.push(rem)
          } catch { /* 提醒失败不影响模式规矩 */ }
          return parts.filter(Boolean).join('\n\n')
        } catch (e) {
          live.lastError = { at: new Date().toISOString(), message: 'prompt-context: ' + e.message }
          return '【记忆核心 · 提示不可读】模式与提醒都暂时读不到，请不要依赖长期记忆作答。'
        }
      },
    })
  }

  // 8.1/8.2 定时器：每 60 秒检查一次（到点做初筛/日维护；对话沉默够久就给活跃主 agent 拉起复核）
  let tick = null
  if (typeof ctx.effect === 'function') {
    tick = () => {
      const result = { maintenance: null, wake: null }
      let ok = true
      try {
        const cfg = getCfg()
        const now = clock()
        const r = runAutoMaintenance(cfg.root, cfg, { now })
        result.maintenance = r
        if (r && !r.skipped && r.actions && r.actions.length) {
          live.lastRoutineAt = now.toISOString()
          live.lastRoutineActions = r.actions
          notify({ type: 'routine', actions: r.actions })
        }
        // 沉默超过设定间隔后的自动整理任务里，先让模型自动固化候选（同一段沉默只跑一次，不阻塞主流程）。
        if (typeof onIdleConsolidate === 'function' && cfg.autoOrganize !== false && reviewGapHours(cfg) !== null) {
          try {
            const p = onIdleConsolidate(now)
            if (p && typeof p.catch === 'function') p.catch(() => { /* 自动固化失败不影响初筛、提醒与唤醒 */ })
          } catch { /* 同上 */ }
        }
        // DSH 在运行且沉默已超过阈值：给活跃主 agent 拉起一次复核（同一段沉默只拉一次）
        if (cfg.autoOrganize !== false && reviewGapHours(cfg) !== null) {
          let list = []
          try {
            const agentsSvc = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
            list = agentsSvc && typeof agentsSvc.list === 'function' ? agentsSvc.list() : []
          } catch { list = [] }
          for (const a of list) {
            const origin = a && a.session && a.session.header ? a.session.header.origin : undefined
            if (origin === 'subagent') continue
            const w = maybeGapWake(a, cfg.root, cfg, { now })
            if (w && w.woke) {
              live.lastGapWakeAt = now.toISOString()
              result.wake = w
              notify({ type: 'gap-wake', mode: 'timer', ...w })
              break
            }
          }
        }
      } catch (e) {
        ok = false
        live.lastError = { at: new Date().toISOString(), message: 'routine: ' + e.message }
      }
      if (ok) live.lastError = null
      return result
    }
    ctx.effect(() => {
      const bootNow = clock()
      // 旧版升级/重载后的第一件事：给沉默钟摆一个基线，绝不拿旧字段或空值误唤醒
      try { ensureConversationBaseline(getCfg().root, { now: bootNow }) } catch (e) {
        live.lastError = { at: new Date().toISOString(), message: 'routine-startup: ' + e.message }
      }
      let r = null
      try { r = runAutoMaintenance(getCfg().root, getCfg(), { now: bootNow }) } catch (e) {
        live.lastError = { at: new Date().toISOString(), message: 'routine-startup: ' + e.message }
      }
      if (r && !r.skipped && r.actions && r.actions.length) {
        live.lastRoutineAt = bootNow.toISOString()
        live.lastRoutineActions = r.actions
        notify({ type: 'routine', actions: r.actions })
      }
      const timer = setInterval(tick, 60_000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    })
  }

  return {
    stats: live,
    tickOnce: () => (tick ? tick() : { maintenance: null, wake: null }),
  }
}

export function formatAutomationReport(root, cfg = {}, live = {}, now = new Date()) {
  let state = null
  try { state = loadAutoState(root) } catch { state = null }
  let cands = 0
  let open = 0
  try { cands = pendingReviewCandidates(root).length } catch { /* 忽略 */ }
  try { open = openPendingCards(root).length } catch { /* 忽略 */ }
  const lines = [
    `强制自动化：自动整理 ${cfg.autoOrganize === false ? '关' : '开'}（晚间初筛触发 ${String(cfg.eveningHour ?? 22).padStart(2, '0')}:30；间隔复核 ${reviewGapHours(cfg) === null ? '关' : `对话沉默超过 ${reviewGapHours(cfg)} 小时触发、不设上限`}；短期→长期自动固化随间隔自动整理运行、同一段沉默只跑一次）；自动预召回 ${cfg.autoRecall === false ? '关' : '开'}（每轮 pre-step 注入 top-${cfg.recallTopK}）`,
    `待办：待复核候选 ${cands} 张｜挂念 open ${open} 条`,
  ]
  if (state) {
    lines.push(`最近运行：上次初筛到 ${state.lastEveningDay || '（无）'}｜上次日维护 ${state.lastMaintenanceDay || '（无）'}｜上次对话 ${state.lastConversationAt || '（无）'}｜上次间隔唤醒 ${state.lastGapWakeAt || '（无）'}｜上次定时检查 ${state.lastRunAt || '（无）'}`)
  }
  try {
    const ac = readJson(root, 'modes/auto-consolidate.json', null)
    if (ac && typeof ac === 'object') lines.push(`自动固化（随间隔整理）：上次按沉默触发 ${ac.lastSilenceRunAt || '（无）'}｜上次模型运行 ${ac.lastRunAt || '（无）'}${ac.lastError ? '｜最近错误：' + ac.lastError : ''}`)
  } catch { /* 忽略 */ }
  if (live && live.lastAutoRecallAt) lines.push(`自动召回：本次运行最近一次 ${live.lastAutoRecallAt}（注入 ${live.lastAutoRecallHits} 张卡）`)
  if (live && live.lastError) lines.push(`自动化最近错误：${live.lastError.message}`)
  return lines.join('\n')
}

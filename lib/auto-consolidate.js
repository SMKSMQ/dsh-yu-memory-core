// MODE-3：短期记忆自动固化 —— 候选由模型决定转正/保留，不再等用户逐张点头。
// 触发时机：对话沉默超过 reviewGapHours（默认 6 小时）后的自动整理（不是一出现候选就立刻转正）。
// 转正复用 consolidate.promoteCandidate（只新建卡、候选快照、巩固日志），状态与尝试记在旁挂账。
import { appendJsonl, readJson, writeJsonAtomic } from './boundary.js'
import { listAllCandidates } from './capture.js'
import { promoteCandidate } from './consolidate.js'
import { readAutoPolicy, SHARED_CATEGORIES } from './mode-auto.js'
import { TONES } from './contract.js'
import { loadAutoState, reviewGapHours } from './routine.js'

export const AUTO_CONSOLIDATE_LOG = 'logs/auto-consolidate.jsonl'
export const AUTO_CONSOLIDATE_STATE = 'modes/auto-consolidate.json'
export const AUTO_CONSOLIDATE_SYSTEM = '你是记忆核心插件的自动固化模块。你只做一件事：把候选卡里真正值得长期留下的条目挑出来转正，其余保留或不动；同时自主判断每张转正卡的归属（陪伴/工作/共享，只有确属已授权共享类别才标共享）。只输出严格 JSON，不要输出解释、代码块或多余文字。'
const MAX_BODY_IN_PROMPT = 1200

export function loadAutoConsolidateState(root) {
  const raw = readJson(root, AUTO_CONSOLIDATE_STATE, null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { attempts: {}, lastRunAt: null, lastError: null, lastSilenceAt: null, lastSilenceRunAt: null }
  return {
    attempts: raw.attempts && typeof raw.attempts === 'object' ? raw.attempts : {},
    lastRunAt: raw.lastRunAt || null,
    lastError: raw.lastError || null,
    lastSilenceAt: raw.lastSilenceAt || null,
    lastSilenceRunAt: raw.lastSilenceRunAt || null,
  }
}

function saveAutoConsolidateState(root, state) {
  writeJsonAtomic(root, AUTO_CONSOLIDATE_STATE, state)
}

function logAuto(root, now, rec) {
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  appendJsonl(root, AUTO_CONSOLIDATE_LOG, { version: 1, type: 'auto_consolidate', at, ...rec })
}

export function buildAutoConsolidatePrompt(candidates, policy) {
  const cats = SHARED_CATEGORIES.map((c) => `${c.id}（${c.label}${policy.authorizedSharedCategories.includes(c.id) && policy.autoShareAuthorized !== false ? '，已授权可自动共享' : '，未授权'}）`).join('；')
  const items = candidates.map((c) => ({
    candidateId: c.id,
    title: c.title,
    body: String(c.body || '').slice(0, MAX_BODY_IN_PROMPT),
    kindHint: c.kindHint || (c.id.startsWith('know-') ? 'knowledge' : 'anchor'),
    tone: c.tone || '',
    topic: c.topic || '',
    scene: c.scene || '',
    clues: Array.isArray(c.clues) ? c.clues : [],
    weightHint: c.weightHint ?? null,
    source: c.source || '',
    createdAt: c.createdAt,
  }))
  return [
    '请逐条判断下面的候选卡：真正值得进入长期记忆（以后还会用到/重要约定/稳定偏好/有价值的知识）的转正，其余 keep 保留，不必为了清空而转正。',
    '只输出一个 JSON 对象，格式：',
    '{"decisions":[{"candidateId":"...","action":"promote"|"keep","weight":1-5,"kind":"anchor"|"knowledge","title":"...","body":"...","tone":"笑|认真|生气|无奈|撒娇|","topic":"...","scene":"...","clues":["最多4个"],"section":"知识卡分区","tag":"知识卡标签","source":"出处","useWhen":"何时适用","notWhen":"何时不适用","content":"知识卡正文","bucket":"companion"|"work"|"shared"|null,"shareCategory":null|"类别id","reason":"一句话理由"}]}',
    `共享类别（只有当卡片确实属于已授权类别时才填 bucket=shared 并给出 shareCategory；未授权类别不得填 shared）：${cats}`,
    '归属口径（由你根据卡片内容自主判断，用户主要只负责纠正）：陪伴=只用于相处/情绪/聊天；工作=工程、项目、工具经验、知识卡；共享=身份关系、长期约定、跨模式偏好、重要共同经历。请尽量给出判断；实在拿不准才填 null，由本地规则兜底。',
    '知识卡（kindHint=knowledge）默认工作，除非确实是跨模式都适用的共同约定。每个 candidateId 都要给出一条 decision。',
    '候选卡：',
    JSON.stringify(items, null, 2),
  ].join('\n')
}

export function parseAutoConsolidateOutput(raw, candidateIds) {
  let text = String(raw || '').trim()
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('模型输出里没有 JSON 对象')
  let obj
  try { obj = JSON.parse(text.slice(start, end + 1)) } catch (e) { throw new Error('模型输出 JSON 解析失败：' + e.message) }
  if (!obj || !Array.isArray(obj.decisions)) throw new Error('模型输出缺少 decisions 数组')
  const allowed = new Set(candidateIds)
  const out = []
  for (const d of obj.decisions) {
    if (!d || typeof d !== 'object') continue
    const candidateId = String(d.candidateId || '').trim()
    if (!allowed.has(candidateId)) continue
    const action = d.action === 'promote' ? 'promote' : 'keep'
    out.push({ ...d, candidateId, action })
  }
  const seen = new Set()
  return out.filter((d) => { if (seen.has(d.candidateId)) return false; seen.add(d.candidateId); return true })
}

function sanitizePromoteInput(d) {
  const input = { candidateId: d.candidateId, weight: Number(d.weight), kind: d.kind }
  for (const k of ['title', 'body', 'tone', 'topic', 'scene', 'exempt', 'section', 'tag', 'source', 'useWhen', 'notWhen', 'content', 'cardId', 'knowledgeId']) {
    if (d[k] !== undefined && d[k] !== null && d[k] !== '') input[k] = String(d[k])
  }
  if (Array.isArray(d.clues)) input.clues = d.clues.map((x) => String(x)).filter(Boolean).slice(0, 4)
  if (!Number.isInteger(input.weight) || input.weight < 1 || input.weight > 5) input.weight = 3
  if (!input.kind) input.kind = undefined
  if (input.tone !== undefined && !TONES.includes(input.tone)) delete input.tone
  if (d.bucket === 'companion' || d.bucket === 'work' || d.bucket === 'shared') input.aiBucket = d.bucket
  if (typeof d.shareCategory === 'string' && d.shareCategory.trim()) input.aiSharedCategory = d.shareCategory.trim()
  if (d.reason) input.aiReason = String(d.reason).slice(0, 300)
  return input
}

/**
 * 跑一次自动固化（供间隔自动整理与手动催办调用）。llm 须提供 stream({provider,model,system,messages,maxTokens,temperature}) 异步迭代器（与 heart 相同）。
 * 失败时不改候选状态，只累计尝试次数；达到上限后跳过，等下次策略或候选变化。
 */
export async function runAutoConsolidation(root, llm, { now = new Date(), getSelection = null, policy = null, force = false, minIntervalMs = 5 * 60_000, dryRun = false } = {}) {
  const p = policy || readAutoPolicy(root)
  if (p.autoConsolidate === false && !force) return { ok: true, skipped: 'disabled', promoted: [], kept: [], errors: [] }
  if (!llm || typeof llm.stream !== 'function') return { ok: true, skipped: 'no_llm', promoted: [], kept: [], errors: [] }
  const state = loadAutoConsolidateState(root)
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  if (!force && state.lastRunAt && now.getTime() - new Date(state.lastRunAt).getTime() < minIntervalMs) {
    return { ok: true, skipped: 'throttled', promoted: [], kept: [], errors: [] }
  }
  const maxAttempts = p.consolidateMaxAttempts || 3
  const alive = listAllCandidates(root).filter((c) => c && c.status === 'candidate')
  const eligible = alive.filter((c) => (state.attempts[c.id]?.count || 0) < maxAttempts)
  if (eligible.length === 0) {
    return { ok: true, skipped: alive.length ? 'exhausted_attempts' : 'no_candidates', promoted: [], kept: [], errors: [] }
  }
  const maxPromote = p.maxPromotePerRun || 3
  const batch = eligible.slice(0, 12)
  let selection = null
  try { selection = getSelection ? getSelection() : null } catch { selection = null }
  if (!selection || !selection.provider || !selection.model) {
    return { ok: true, skipped: 'no_model_route', promoted: [], kept: [], errors: [] }
  }
  const prompt = buildAutoConsolidatePrompt(batch, p)
  let raw = ''
  try {
    const stream = llm.stream({
      provider: selection.provider, model: selection.model, system: AUTO_CONSOLIDATE_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: Math.min(4000, 600 + batch.length * 420), temperature: 0.2,
    })
    for await (const ch of stream) {
      if (ch && ch.type === 'text-delta' && typeof ch.text === 'string') raw += ch.text
    }
  } catch (e) {
    const msg = 'llm.stream: ' + (e && e.message ? e.message : String(e))
    for (const c of batch) {
      const prev = state.attempts[c.id] || { count: 0 }
      state.attempts[c.id] = { count: prev.count + 1, lastAt: at, lastError: msg.slice(0, 200) }
    }
    state.lastRunAt = at; state.lastError = msg.slice(0, 300)
    if (!dryRun) { saveAutoConsolidateState(root, state); logAuto(root, now, { action: 'error', error: msg.slice(0, 300), candidateIds: batch.map((c) => c.id), provider: selection.provider, model: selection.model }) }
    return { ok: false, error: msg, promoted: [], kept: [], errors: [msg] }
  }
  let decisions
  try { decisions = parseAutoConsolidateOutput(raw, batch.map((c) => c.id)) }
  catch (e) {
    const msg = e.message || String(e)
    for (const c of batch) {
      const prev = state.attempts[c.id] || { count: 0 }
      state.attempts[c.id] = { count: prev.count + 1, lastAt: at, lastError: msg.slice(0, 200) }
    }
    state.lastRunAt = at; state.lastError = msg.slice(0, 300)
    if (!dryRun) { saveAutoConsolidateState(root, state); logAuto(root, now, { action: 'error', error: msg.slice(0, 300), candidateIds: batch.map((c) => c.id), provider: selection.provider, model: selection.model }) }
    return { ok: false, error: msg, promoted: [], kept: [], errors: [msg] }
  }
  const promoted = []
  const kept = []
  const errors = []
  const byId = new Map(batch.map((c) => [c.id, c]))
  for (const d of decisions) {
    const cand = byId.get(d.candidateId)
    if (!cand) continue
    if (d.action !== 'promote') {
      kept.push({ candidateId: cand.id, reason: d.reason || '模型判断暂不转正' })
      continue
    }
    if (promoted.length >= maxPromote) {
      kept.push({ candidateId: cand.id, reason: '本次转正配额已满，保留到下次' })
      continue
    }
    if (dryRun) { promoted.push({ candidateId: cand.id, dryRun: true, decision: d }); continue }
    try {
      const input = sanitizePromoteInput(d)
      const r = promoteCandidate(root, input, { now })
      promoted.push({ candidateId: cand.id, cards: r.cards, candidate: r.candidate, attributionError: r.attributionError || null })
      delete state.attempts[cand.id]
      logAuto(root, now, { action: 'promote', candidateId: cand.id, cards: r.cards.map((c) => c.id), provider: selection.provider, model: selection.model, note: String(d.reason || '').slice(0, 200) })
    } catch (e) {
      const msg = e.message || String(e)
      errors.push({ candidateId: cand.id, error: msg })
      const prev = state.attempts[cand.id] || { count: 0 }
      state.attempts[cand.id] = { count: prev.count + 1, lastAt: at, lastError: msg.slice(0, 200) }
      logAuto(root, now, { action: 'error', candidateId: cand.id, error: msg.slice(0, 300) })
    }
  }
  // 模型没给出的候选视为 keep（保留），不累计失败
  for (const c of batch) {
    if (!decisions.some((d) => d.candidateId === c.id)) kept.push({ candidateId: c.id, reason: '模型未给出决定，保留' })
  }
  state.lastRunAt = at
  state.lastError = errors.length ? errors.map((e) => e.error).join('；').slice(0, 300) : null
  if (!dryRun) {
    saveAutoConsolidateState(root, state)
    logAuto(root, now, { action: 'run', provider: selection.provider, model: selection.model, processed: decisions.length, promoted: promoted.map((x) => x.candidateId), kept: kept.map((x) => x.candidateId), errors: errors.length })
  }
  return { ok: errors.length === 0, promoted, kept, errors, provider: selection.provider, model: selection.model, processed: decisions.length }
}

/**
 * 对话沉默超过 reviewGapHours（默认 6 小时）后的自动整理入口：
 * 同一段沉默只跑一次自动固化（不会一有新候选就转正）；策略关闭/未到点/已跑过/没有候选直接跳过，不调用模型。
 */
export async function maybeIdleAutoConsolidate(root, llm, { now = new Date(), getSelection = null, cfg = {}, policy = null, dryRun = false } = {}) {
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  const empty = { promoted: [], kept: [], errors: [] }
  if (cfg && cfg.autoOrganize === false) return { ok: true, skipped: 'auto_organize_off', ...empty }
  const gap = reviewGapHours(cfg || {})
  if (gap === null) return { ok: true, skipped: 'gap_off', ...empty }
  let auto = null
  try { auto = loadAutoState(root) } catch { auto = null }
  const lastTalk = auto && auto.lastConversationAt ? Date.parse(auto.lastConversationAt) : NaN
  if (!Number.isFinite(lastTalk)) return { ok: true, skipped: 'no_baseline', ...empty }
  const gapMs = gap * 3600_000
  if (now.getTime() - lastTalk < gapMs) return { ok: true, skipped: 'not_idle', ...empty }
  const p = policy || readAutoPolicy(root)
  if (p.autoConsolidate === false) return { ok: true, skipped: 'disabled', ...empty }
  if (!llm || typeof llm.stream !== 'function') return { ok: true, skipped: 'no_llm', ...empty }
  const state = loadAutoConsolidateState(root)
  if (state.lastSilenceAt && state.lastSilenceAt === auto.lastConversationAt) return { ok: true, skipped: 'already_ran_for_silence', ...empty }
  const alive = listAllCandidates(root).filter((c) => c && c.status === 'candidate')
  if (alive.length === 0) return { ok: true, skipped: 'no_candidates', ...empty }
  const prevSilence = state.lastSilenceAt
  state.lastSilenceAt = auto.lastConversationAt
  state.lastSilenceRunAt = at
  if (!dryRun) saveAutoConsolidateState(root, state)
  const r = await runAutoConsolidation(root, llm, { now, getSelection, policy: p, force: true, dryRun })
  // 没有可用模型路由时不算跑过这段沉默，之后路由恢复仍可在同一段沉默内补跑。
  if (r && r.skipped === 'no_model_route' && !dryRun) {
    const st = loadAutoConsolidateState(root)
    st.lastSilenceAt = prevSilence
    saveAutoConsolidateState(root, st)
  }
  return { ...r, silenceAt: auto.lastConversationAt }
}

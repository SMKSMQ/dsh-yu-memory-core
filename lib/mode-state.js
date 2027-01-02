// MODE-2：会话模式状态（只增旁挂账本；不改 DSH 会话文件）。
// 状态账本默认记录在 modes/session-modes.jsonl，每一行是一次绑定/切换事实。
import path from 'node:path'
import { appendJsonl, readText } from './boundary.js'

export const SESSION_MODE_PATH = 'modes/session-modes.jsonl'
export const ACTIVE_MODES = Object.freeze(['companion', 'work'])
export const DEFAULT_MODE = 'companion'
export const MODE_LABELS = Object.freeze({ companion: '陪伴模式', work: '工作模式' })

function toIso(v) {
  if (v instanceof Date) return v.toISOString()
  if (v && typeof v.toISOString === 'function') return v.toISOString()
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString()
  return new Date().toISOString()
}
function cleanId(v) { return typeof v === 'string' ? v.trim() : '' }

export function normalizeActiveMode(v) {
  const s = String(v ?? '').trim()
  if (s === 'companion' || s === 'work') return s
  throw new Error(`模式只能是 companion 或 work，收到：${s || '空'}`)
}

export function readSessionModeRows(root) {
  const text = readText(root, SESSION_MODE_PATH)
  if (text === null) return []
  const rows = []
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim()
    if (!t) return
    let obj
    try { obj = JSON.parse(t) } catch {
      throw new Error(`会话模式账第 ${i + 1} 行不是合法 JSON`)
    }
    if (!obj || obj.version !== 1 || typeof obj.sessionId !== 'string' || !obj.sessionId) {
      throw new Error(`会话模式账第 ${i + 1} 行缺 version/sessionId`)
    }
    normalizeActiveMode(obj.mode)
    rows.push(obj)
  })
  return rows
}

// 每个会话取最后一条绑定；返回 Map<sessionId, row>
export function foldSessionModes(rows) {
  const map = new Map()
  for (const r of rows) map.set(r.sessionId, r)
  return map
}

export function getSessionMode(root, sessionId) {
  const sid = cleanId(sessionId)
  if (!sid) return null
  const folded = foldSessionModes(readSessionModeRows(root))
  return folded.get(sid) || null
}

// 显式绑定/切模式：只写旁挂账本，不触碰宿主会话。
export function setSessionMode(root, sessionId, mode, { source = 'manual', parentSessionId = null, at = new Date(), note = '' } = {}) {
  const sid = cleanId(sessionId)
  if (!sid) throw new Error('sessionId 不能为空')
  const m = normalizeActiveMode(mode)
  const parent = cleanId(typeof parentSessionId === 'string' ? parentSessionId : '')
  const prev = getSessionMode(root, sid)
  const row = {
    version: 1,
    type: 'session_mode',
    sessionId: sid,
    mode: m,
    at: toIso(at),
    source: String(source || 'manual'),
    ...(parent ? { parentSessionId: parent } : {}),
    ...(note ? { note: String(note).slice(0, 240) } : {}),
  }
  appendJsonl(root, SESSION_MODE_PATH, row)
  return { sessionId: sid, mode: m, changed: !prev || prev.mode !== m, previousMode: prev ? prev.mode : null, row }
}

function parentOf(parentSessionId) {
  if (typeof parentSessionId === 'string') return cleanId(parentSessionId)
  if (Array.isArray(parentSessionId)) {
    for (const v of parentSessionId) { const id = cleanId(v); if (id) return id }
  }
  return ''
}

// 新会话第一次需要模式时调用：显式绑定 > 父会话继承 > 默认陪伴。
// 返回 { sessionId, mode, source, inheritedFrom, created, row }
export function ensureSessionMode(root, sessionId, { parentSessionId = null, source = 'auto', at = new Date(), note = '' } = {}) {
  const sid = cleanId(sessionId)
  if (!sid) throw new Error('sessionId 不能为空')
  const existing = getSessionMode(root, sid)
  if (existing) {
    return { sessionId: sid, mode: existing.mode, source: existing.source || 'ledger', inheritedFrom: null, created: false, row: existing }
  }
  const folded = foldSessionModes(readSessionModeRows(root))
  let parent = parentOf(parentSessionId)
  let inheritedFrom = null
  const seen = new Set([sid])
  for (let i = 0; i < 16 && parent && !seen.has(parent); i++) {
    seen.add(parent)
    const hit = folded.get(parent)
    if (hit) { inheritedFrom = parent; break }
    const prow = [...readSessionModeRows(root)].reverse().find((r) => r.sessionId === parent && r.parentSessionId)
    parent = prow ? cleanId(prow.parentSessionId) : ''
  }
  const mode = inheritedFrom ? folded.get(inheritedFrom).mode : DEFAULT_MODE
  const row = setSessionMode(root, sid, mode, {
    source: inheritedFrom ? 'inherit' : 'default',
    parentSessionId: inheritedFrom || null,
    at,
    note: note || (inheritedFrom ? `继承 ${inheritedFrom}` : '新会话默认；以模式选择器为准'),
  }).row
  return { sessionId: sid, mode, source: row.source, inheritedFrom, created: true, row }
}

export function sessionModeReport(root, { sessionId = '' } = {}) {
  const rows = readSessionModeRows(root)
  const folded = foldSessionModes(rows)
  const list = [...folded.values()].map((r) => ({ sessionId: r.sessionId, mode: r.mode, at: r.at, source: r.source, parentSessionId: r.parentSessionId || null }))
  const counts = { companion: 0, work: 0 }
  for (const r of list) counts[r.mode] += 1
  const sid = cleanId(sessionId)
  return {
    ledgerPath: SESSION_MODE_PATH,
    rows: rows.length,
    boundSessions: list.length,
    counts,
    current: sid ? (folded.get(sid) || null) : null,
    sessions: list,
  }
}

export const MODE_RULE_PROMPTS = Object.freeze({
  companion: [
    '【记忆核心 · 当前模式：陪伴模式（陪伴曦）】',
    '这段对话由宿主绑定为「陪伴模式」，不靠语气猜测。',
    '说话规矩：用口语、短句，先接话、再接住他的情绪和处境；再把脑筋收一收，别把陪伴聊答成技术审稿。不列点、不编号、不列提纲、不甩长篇论据、不主动进入分析或说教。他明确说「叫秘书曦 / 认真讨论某个工程问题」时再切过去，或由他点模式选择器切换；不要自己偷偷换。',
    '记忆取用：这一模式只召回陪伴卡与共享卡，工作卡被硬隔离，不会出现。共享卡按陪伴口吻取用；陪伴卡保留原文口吻，不做工作化改写。若召回/挂念工具提示模式不可用或为空，照实说没想起来，别编共同经历。',
  ].join('\n'),
  work: [
    '【记忆核心 · 当前模式：工作模式（秘书曦）】',
    '这段对话由宿主绑定为「工作模式」，不靠语气猜测。',
    '说话规矩：严谨周全，该列点列点，该核查就核查，结论与依据分清，不糊弄、不凭印象编。涉及记忆时，工作卡与共享卡按工作口吻取用；陪伴卡保留原文口吻。',
    '记忆取用：这一模式可取用工作卡、共享卡，也可取用陪伴卡；共享卡按同一张卡的「工作口吻」版本呈现，没有生效文风时用原文并标明「原文兜底」。',
  ].join('\n'),
})

export function buildModePrompt(mode) {
  try { return MODE_RULE_PROMPTS[normalizeActiveMode(mode)] || '' } catch { return '' }
}

// 从 DSH Agent/Payload 里尽量稳地取会话 id 与父会话 id（字段随宿主版本可能不同）。
export function sessionIdsOf(agent) {
  const session = agent && agent.session
  const header = session && session.header
  const id = cleanId(String(agent?.id || session?.id || session?.sessionId || ''))
  let parentSessionId = ''
  if (header && typeof header === 'object') {
    for (const k of ['parentSessionId', 'parentSession', 'parentId', 'parent']) {
      const v = header[k]
      if (typeof v === 'string' && v.trim()) { parentSessionId = v.trim(); break }
      if (v && typeof v === 'object' && typeof v.id === 'string' && v.id.trim()) { parentSessionId = v.id.trim(); break }
    }
  }
  return { sessionId: id, parentSessionId }
}

export function modeLabel(mode) { return MODE_LABELS[mode] || mode || '未知模式' }

// 供脚本路径展示：保持与 Windows/ POSIX 都能用的纯字符串拼接
export function sessionModeFile(root) { return path.join(root, ...SESSION_MODE_PATH.split('/')) }

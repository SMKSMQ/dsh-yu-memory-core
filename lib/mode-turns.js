// 阶段5：按模式标签侧挂采集的对话正文账本（只增，不改 DSH 会话文件、卡片与召回）。
// 行类型：{ version:1, type:'corpus_turn', id, sessionId, mode, turn, at, userSeqs, assistantSeq, userText, assistantText, endReason? }
// 未标/坏 mode 的行不从陪伴/工作任一侧导出（宁缺毋滥）；坏行与缺模式行显式计数，供导出报告查看。

import { appendJsonl, readText } from './boundary.js'

export const CONVERSATION_TURNS_PATH = 'modes/corpus-turns.jsonl'
export const CONVERSATION_TURNS_VERSION = 1
export const CONVERSATION_MODES = ['companion', 'work']

/** 取一条消息里的正文文本块（text），合并为字符串并 trim；没有文本返回 ''。 */
export function extractTextBlocks(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) parts.push(b.text)
  }
  return parts.join('\n').trim()
}

function toIso(at) {
  if (at instanceof Date) return at.toISOString()
  const d = new Date(at === undefined || at === null ? Date.now() : at)
  if (Number.isNaN(d.getTime())) return new Date().toISOString()
  return d.toISOString()
}

/**
 * 追加一条真实回合正文（append-only）。
 * 校验：sessionId 非空；mode 只能是 companion|work；用户与助手正文都必须非空。
 */
export function recordConversationTurn(root, opts = {}) {
  const sessionId = String(opts.sessionId ?? '').trim()
  if (!sessionId) throw new Error('recordConversationTurn: sessionId 不能为空')
  const mode = opts.mode
  if (!CONVERSATION_MODES.includes(mode)) throw new Error(`recordConversationTurn: 模式只能是 companion 或 work，收到：${mode}`)
  const userText = String(opts.userText ?? '').trim()
  const assistantText = String(opts.assistantText ?? '').trim()
  if (!userText) throw new Error('recordConversationTurn: 用户正文为空，不记')
  if (!assistantText) throw new Error('recordConversationTurn: 助手正文为空，不记')
  const userSeqs = Array.isArray(opts.userSeqs) ? opts.userSeqs.filter((n) => Number.isInteger(n)) : []
  const assistantSeq = Number.isInteger(opts.assistantSeq) ? opts.assistantSeq : null
  const turn = Number.isInteger(opts.turn) ? opts.turn : null
  const id = `${sessionId}:${turn ?? 0}:${userSeqs.join('-') || '0'}:${assistantSeq ?? '0'}`
  const row = {
    version: CONVERSATION_TURNS_VERSION,
    type: 'corpus_turn',
    id,
    sessionId,
    mode,
    turn,
    at: toIso(opts.at),
    userSeqs,
    assistantSeq,
    userText,
    assistantText,
  }
  if (opts.turnEndReason && opts.turnEndReason !== 'completed') row.endReason = String(opts.turnEndReason)
  appendJsonl(root, CONVERSATION_TURNS_PATH, row)
  return row
}

/**
 * 读正文账本（只读）。返回 { rows, unlabeled, invalid, legacy }：
 *  - rows：带合法 companion/work 标签、类型与正文完整的行；
 *  - unlabeled：缺 mode 或 mode 非法的行数（不导出）；
 *  - invalid：坏 JSON/非对象/缺 sessionId/正文为空的行数（不导出）；
 *  - legacy：旧版本（无 type 或 type 不是 corpus_turn、有 sessionId 但无 mode）的计数，已含在 unlabeled 里。
 */
export function readConversationTurns(root) {
  const text = readText(root, CONVERSATION_TURNS_PATH)
  if (text === null || text === '') return { rows: [], unlabeled: 0, invalid: 0, legacy: 0 }
  const rows = []
  let unlabeled = 0
  let invalid = 0
  let legacy = 0
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    let obj
    try { obj = JSON.parse(s) } catch { invalid++; continue }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { invalid++; continue }
    const userText = typeof obj.userText === 'string' ? obj.userText.trim() : ''
    const assistantText = typeof obj.assistantText === 'string' ? obj.assistantText.trim() : ''
    if (!userText || !assistantText) { invalid++; continue }
    const sid = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : ''
    if (!sid) {
      // 旧式/旁挂行若没有 sessionId 也无 mode：按未标计数；若带了合法 mode 也无会话归属，按坏行跳过。
      if (CONVERSATION_MODES.includes(obj.mode)) invalid++
      else unlabeled++
      continue
    }
    const isTurnType = obj.type === 'corpus_turn'
    if (!isTurnType) {
      // 旧记录没有 type 或类型不同：若没有合法 mode 按未标（legacy）计数；有合法 mode 但不是 corpus_turn 也不导出，按未标处理更保守。
      unlabeled++
      if (!CONVERSATION_MODES.includes(obj.mode) || typeof obj.type === 'undefined') legacy++
      continue
    }
    if (!CONVERSATION_MODES.includes(obj.mode)) { unlabeled++; continue }
    rows.push(obj)
  }
  return { rows, unlabeled, invalid, legacy }
}

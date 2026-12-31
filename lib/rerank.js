// 向量召回后的轻量重排：语义相似度仍是主体；只补三个通用信号——
// ① 标题/线索/适用条件里的字面聚焦（正文仍交给向量）
// ② “现在/这段时间/还/换成哪一版”这类当前状态问句，才看重更正、临时改动与时效
// ③ 标题里的更正/改动/定稿标记，配合“是否最近”加权；不做任何按人、按卡的硬编码
export const RERANK_PARAMS = Object.freeze({
  lexicalWeight: 0.18,
  correctionWeight: 0.12,
  halfLifeDays: 21,
  topicalLexical: 0.15,
})

const CORRECTION_RE = /更正|纠正|修正|澄清|申明/
const CHANGE_RE = /换成|改成|改为|改到|改去|换去|换到|转去|以后.{0,6}不|不做.{0,8}了|停止|暂停|停业|闭店|取代|替代/
const FINAL_RE = /定稿|最终版|最终/
const CURRENT_INTENT_RE = /现在|目前|如今|当前|最新|最终|这段时间|这阵子|近期|眼下|近来|还(?:会|在|是|有|打算|继续|留着|长期|能|要|做|回|想|算|住)|换成|改成|改到|改为|哪一版|已经/

export function normalizeForLex(s) {
  return String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function bigrams(s) {
  const a = [...normalizeForLex(s)]
  const out = []
  for (let i = 0; i + 1 < a.length; i++) out.push(a[i] + a[i + 1])
  return out
}

// 只拿卡片“门面”建词典：标题 + 线索 + 适用条件；正文细节靠语义向量。
export function buildLexicalModel(cards) {
  const docs = new Map()
  const df = new Map()
  for (const card of cards || []) {
    const hay = [card.title, ...(card.clues || []), card.useWhen].filter(Boolean).join(' ')
    const tok = new Set(bigrams(hay))
    docs.set(card.id, tok)
    for (const t of tok) df.set(t, (df.get(t) || 0) + 1)
  }
  return { docs, df, N: docs.size }
}

export function lexicalCoverage(model, query, cardId) {
  const qTok = [...new Set(bigrams(query))]
  if (qTok.length === 0 || !model || model.N === 0) return 0
  let total = 0
  let matched = 0
  const doc = model.docs.get(cardId)
  for (const t of qTok) {
    const w = Math.log(1 + (model.N + 1) / ((model.df.get(t) || 0) + 1))
    total += w
    if (doc && doc.has(t)) matched += w
  }
  return total > 0 ? matched / total : 0
}

export function isCurrentStateQuery(query) {
  return CURRENT_INTENT_RE.test(String(query ?? ''))
}

// 只看标题：正文里出现“更正”二字不代表这张卡本身是更正/改动卡。
export function correctionMarker(card) {
  const t = String(card?.title ?? '')
  if (CORRECTION_RE.test(t)) return 1
  if (CHANGE_RE.test(t)) return 0.6
  if (FINAL_RE.test(t)) return 0.4
  return 0
}

// 输入候选条目（至少要有 card、relevance=sim、exempt）；返回按新分排好的新数组。
// 新分 = sim + lexicalWeight*lex + (当前状态问句 ? correctionWeight*correction*recency : 0)
export function rerankVectorItems(items, { cards, query, now = new Date() } = {}) {
  const list = Array.isArray(items) ? items : []
  const model = buildLexicalModel(cards || list.map((it) => it.card))
  const current = isCurrentStateQuery(query)
  const halfLifeMs = RERANK_PARAMS.halfLifeDays * 86400000
  const enriched = list.map((it, index) => {
    const lex = lexicalCoverage(model, query, it.card.id)
    const corr = correctionMarker(it.card)
    const created = Date.parse(it.card.createdAt || '') || 0
    return { it, index, lex, corr, created }
  })
  // 时效锚点取“字面聚焦够”的候选里最新的一张。下限既看绝对覆盖（不低于 0.05），
  // 也看本回最高覆盖的一半；这样“体检现在约在哪天”这种整句只擦到 0.148 的
  // 问句也能拿到时效加权，同时不会被别的话题里更新的更正卡抢走锚点。
  let newest = 0
  let maxLex = 0
  for (const e of enriched) maxLex = Math.max(maxLex, e.lex)
  const anchorFloor = Math.min(RERANK_PARAMS.topicalLexical, Math.max(0.05, maxLex * 0.5))
  for (const e of enriched) {
    if (e.lex >= anchorFloor) newest = Math.max(newest, e.created)
  }
  const scored = enriched.map((e) => {
    const recency = current && newest > 0 && e.created > 0 ? Math.exp(-Math.max(0, newest - e.created) / halfLifeMs) : 0
    const rankScore = (Number(e.it.relevance) || 0) + RERANK_PARAMS.lexicalWeight * e.lex
      + (current ? RERANK_PARAMS.correctionWeight * e.corr * recency : 0)
    return {
      ...e.it,
      rankScore: Math.round(rankScore * 1e6) / 1e6,
      rerank: { lexical: Math.round(e.lex * 1e4) / 1e4, correction: e.corr, recency: Math.round(recency * 1e4) / 1e4, vectorRank: e.index + 1 },
    }
  })
  scored.sort((a, b) => (b.rankScore - a.rankScore) || ((Number(b.relevance) || 0) - (Number(a.relevance) || 0)) || a.card.id.localeCompare(b.card.id))
  return { items: scored, meta: { applied: true, version: 'rr2', ...RERANK_PARAMS, currentIntent: current } }
}

// 指代/承接问句的向量查询改写：当前提问重复两次占主位，再拼最近几轮真人原话作背景。
// 取空/无上文时原样返回，保持旧行为。
export function buildRecallQuery(text, context) {
  const base = String(text ?? '').trim()
  if (!base) return ''
  const lines = Array.isArray(context) ? context : (typeof context === 'string' ? context.split('\n') : [])
  const ctx = lines.map((s) => String(s ?? '').trim()).filter(Boolean).slice(-3).map((s) => s.length > 300 ? s.slice(0, 300) + '…' : s)
  if (ctx.length === 0) return base
  return `${base}\n${base}\n${ctx.join('\n')}`
}

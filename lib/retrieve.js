// 找出来用 · 检索层（Step 4）：
// 4.1 线索抽取 extractClues —— 从当前话/图片描述抽主题词、人物、场合，并对齐卡片词表
// 4.2 范围匹配 matchCards —— 线索 → 主题团/关键词/正文命中，把大库先缩成相关一片
// 4.3 综合分排序 rankCards / recall —— 豁免优先、weight + 用到次数 + 衰减，取 top-k 卡片全文
// 4.4 前置召回钩子 —— 系统提示节（在 index.js 注册，要求回话前/主动说话前先 memory_recall）
// 4.5 用到记账 markUsed —— 只算真写进回答或决定的那次；同一对话同一张卡最多 +1
// 只读长期卡片（锚点+知识，status=active）；不建向量库，不改卡片原文；usage 是派生账本可原子替换。

import fs from 'node:fs'
import path from 'node:path'
import {
  PATHS, DEFAULT_CONFIG, isExempt, compositeScore, secondWeight, emptyUsage, validateUsage,
} from './contract.js'
import { resolveInRoot, readText, readJson, writeJsonAtomic } from './boundary.js'
import { listPending, pendingView } from './pending.js'
import { readModeContext, resolveReadableCards, modeContextDiagnostics } from './mode-read.js'
import { normalizeActiveMode } from './mode-state.js'
import { readNoteStyleRows, foldNoteStyleRows, decoratePendingNote } from './note-style.js'

/* ------------------------------------------------ frontmatter 解析 ---- */

function parseScalar(raw) {
  const s = String(raw).trim()
  if (s === '') return ''
  if (s === 'true') return true
  if (s === 'false') return false
  if (s === 'null' || s === '~') return null
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try { return JSON.parse(s) } catch { /* fall through */ }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'")
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return s
}

export function parseFrontmatter(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '')
  if (!raw.startsWith('---')) return { meta: {}, body: raw.trim() }
  const lines = raw.split(/\r?\n/)
  if (lines[0].trim() !== '---') return { meta: {}, body: raw.trim() }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break }
  }
  if (end < 0) return { meta: {}, body: raw.trim() }
  const meta = {}
  for (let i = 1; i < end; i++) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let val = line.slice(idx + 1)
    // 去掉未加引号的行尾注释（只处理 " # ..."）
    if (!/^\s*["']/.test(val)) val = val.replace(/\s+#.*$/, '')
    meta[key] = parseScalar(val)
  }
  const body = lines.slice(end + 1).join('\n').trim()
  return { meta, body }
}

function asStringArray(v) {
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean)
  if (typeof v === 'string' && v.trim()) return v.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)
  return []
}

function listMdFiles(absDir) {
  if (!fs.existsSync(absDir)) return []
  return fs.readdirSync(absDir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.md$/i.test(e.name))
    .map((e) => e.name)
    .sort()
}

/* ------------------------------------------------ 长期卡片读取 ---- */

export function loadCards(root) {
  const cards = []
  const warnings = []
  const specs = [
    { dir: PATHS.anchorsDir, kind: 'anchor' },
    { dir: PATHS.knowledgeEntriesDir, kind: 'knowledge' },
  ]
  for (const spec of specs) {
    const absDir = resolveInRoot(root, spec.dir)
    for (const file of listMdFiles(absDir)) {
      const rel = `${spec.dir}/${file}`
      try {
        const text = readText(root, rel)
        if (text === null) continue
        const { meta, body } = parseFrontmatter(text)
        const id = String(meta.id || file.replace(/\.md$/i, ''))
        const status = String(meta.status || 'active')
        if (status !== 'active') continue
        const weightRaw = Number(meta.weight)
        const weight = Number.isInteger(weightRaw) && weightRaw >= 1 && weightRaw <= 5 ? weightRaw : 1
        const card = {
          id,
          kind: spec.kind,
          title: String(meta.title || id),
          weight,
          tone: meta.tone === undefined || meta.tone === null ? '' : String(meta.tone),
          topic: meta.topic === undefined || meta.topic === null ? '' : String(meta.topic),
          scene: meta.scene === undefined || meta.scene === null ? '' : String(meta.scene),
          section: meta.section === undefined || meta.section === null ? '' : String(meta.section),
          tag: meta.tag === undefined || meta.tag === null ? '' : String(meta.tag),
          source: meta.source === undefined || meta.source === null ? '' : String(meta.source),
          useWhen: meta.useWhen === undefined || meta.useWhen === null ? '' : String(meta.useWhen),
          notWhen: meta.notWhen === undefined || meta.notWhen === null ? '' : String(meta.notWhen),
          createdAt: String(meta.createdAt || meta.created || ''),
          status,
          exempt: meta.exempt === undefined || meta.exempt === null ? 'none' : meta.exempt,
          supersedes: meta.supersedes === undefined || meta.supersedes === null ? '' : String(meta.supersedes),
          clues: asStringArray(meta.clues),
          eventId: meta.eventId ? String(meta.eventId) : '',
          file: rel,
          body: body || '',
          text,
        }
        if (isExempt(card)) card.exemptFlag = true
        else card.exemptFlag = false
        cards.push(card)
      } catch (e) {
        warnings.push(`${rel}: ${e.message}`)
      }
    }
  }
  return { cards, warnings }
}

/* ------------------------------------------------ 4.1 线索抽取 ---- */

function normTerm(s) {
  return String(s ?? '').trim().toLowerCase()
}

function segment(text) {
  const s = String(text ?? '')
  if (!s) return []
  const out = []
  try {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      const seg = new Intl.Segmenter('zh', { granularity: 'word' })
      for (const part of seg.segment(s)) {
        if (part.isWordLike) out.push(part.segment)
      }
      return out
    }
  } catch { /* fall through */ }
  // 降级：中文按连续片段、英文按单词
  for (const m of s.matchAll(/[\u4e00-\u9fa5]+|[A-Za-z0-9_]+/g)) out.push(m[0])
  return out
}

/* ---- Step 9：线索清洗（停用词 / 单字过滤 / 子串合并）---- */

const SINGLE_CHAR_ALLOW = new Set()

const STOPWORDS = new Set([
  // 中文虚词、代词、指代、程度、时间泛词
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '就', '也', '都',
  '很', '还', '又', '和', '与', '及', '或', '被', '把', '给', '让', '对', '跟', '比', '吗',
  '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '啦', '嘛', '着', '过', '得', '地', '之', '其',
  '此', '该', '各', '每', '某', '哪', '谁', '啥', '一', '二', '三', '个', '有', '没', '不',
  '要', '会', '能', '可', '好', '真', '太', '最', '更', '再', '才', '只', '先', '已', '曾',
  '将', '则', '而', '但', '却', '所', '以', '为', '于', '中', '上', '下', '里', '外', '前',
  '后', '内', '间', '时', '候', '这个', '那个', '这些', '那些', '这样', '那样',
  '这种', '那种', '这里', '那里', '这次', '那次', '之前', '之后', '以前', '以后', '现在',
  '可以', '不能', '不会', '不是', '就是', '还是', '或者', '但是', '因为', '所以', '如果',
  '虽然', '然后', '而且', '并且', '不过', '而已', '一个', '一下', '一些', '一点', '什么',
  '怎么', '怎样', '如何', '为什么', '觉得', '认为', '知道', '可能', '应该', '需要', '真的',
  '比较', '非常', '特别', '已经', '正在', '还在', '没有', '看看', '说说', '讲讲', '聊聊',
  '告诉', '帮忙', '帮我', '请问', '详细', '具体', '简单', '改进', '问题', '解决', '下来',
  '起来', '出来', '过来', '一起', '一直', '一样', '时候', '东西', '事情', '方面', '情况',
  '以及', '关于', '对于', '通过', '进行', '能够', '是否', '有没有', '是不是', '好不好',
  // Step 9.1：实测补漏的口语/指代/判断类虚词
  '这边', '那边', '新的', '旧的', '原来的', '估计', '大概', '也许', '应该',
  '好像', '似乎', '感觉', '其实', '确实', '当然', '看不到', '看到', '看不见',
  '看得见', '啥也', '啥都', '是的', '的是', '指代', '啥意思', '意思', '判断',
  '搞不清', '看不清', '那儿', '这儿', '哪里', '哪些', '哪个', '怎么办', '怎么回事',
  'ok', 'okay', '检查', '查看', '修改', '准确', '简洁', '达到', '预期', '目标', '情况',
  '回归', '正题', '洗漱', '回来', '咱们', '我们', '你们', '他们', '她们', '它们',
  '一下', '之后', '之前', '之后', '刚刚', '现在', '今天', '今晚', '明天', '刚才',
  '内容', '话题', '功能', '测试', '试试', '试一下', '聊什么', '聊一下', '讨论', '帮忙测',
  // Step 9.9：10 轮实测里被两字片段/口头词带偏的噪声词（宁缺毋滥）
  '下了', '上了', '通知', '正常', '还早', '小时', '瞎聊', '听说', '不知道', '对话',
  '开始', '助手', '不要',
  // Step 9.10：第二轮实测补漏的高频通用词（口语/情感/时间泛词，不承载具体主题）
  '喜欢', '时间', '做好', '老实', '安静', '不像', '我想', '要有', '只要', '一次',
  // 英文常见停用词
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of', 'and',
  'or', 'in', 'on', 'at', 'for', 'with', 'that', 'this', 'these', 'those', 'it', 'its',
  'as', 'by', 'from', 'but', 'not', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
  'would', 'can', 'could', 'should', 'i', 'you', 'he', 'she', 'we', 'they', 'me', 'my',
  'your', 'his', 'her', 'our', 'their', 'am', 'so', 'if', 'then', 'than', 'too', 'very',
])

export function isStopTerm(raw) {
  const v = normTerm(raw)
  if (!v) return true
  if (STOPWORDS.has(v)) return true
  if (v.length > 40) return true
  if (/^[\u4e00-\u9fa5]$/.test(v)) return !SINGLE_CHAR_ALLOW.has(v)
  if (/^[a-z]$/.test(v)) return true
  return false
}

// 清洗线索：停用词/单字过滤 → 去重 → 子串合并（短词被更长词包含时只留长词）
function cleanClues(list) {
  const out = []
  const seen = new Set()
  for (const raw of list) {
    const t = normTerm(raw)
    if (isStopTerm(t) || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out.filter((t) => !out.some((o) => o !== t && o.length > t.length && o.includes(t)))
}

function buildVocab(cards) {
  const vocab = new Set()
  for (const c of cards) {
    for (const t of [c.topic, c.title, c.section, c.tag, ...(c.clues || [])]) {
      const v = normTerm(t)
      if (v && v.length <= 40 && !isStopTerm(v)) vocab.add(v)
      // 标题/主题等整句也切出词，让「自动备份」「记忆核心」这类词能作为线索命中
      for (const tok of segment(String(t ?? ''))) {
        const w = normTerm(tok)
        if (w.length >= 2 && w.length <= 40 && !isStopTerm(w)) vocab.add(w)
      }
    }
  }
  return vocab
}

// Step 9.11：自动召回专用词表——锚点仍只用「线索 + 主题」，不从故事性标题/正文抽词；
// 知识卡是把以后用得上的道理、方法写下来，title/section/tag/useWhen 本来就是“什么时候该用我”的索引，
// 所以它们也入场（只入索引字段，不碰正文 body/notWhen/source）。同时统计 df，太普遍的直接不当线索。
function autoVocabFields(c) {
  const fields = [c.topic, ...(c.clues || [])]
  if (c.kind === 'knowledge') fields.push(c.title, c.section, c.tag, c.useWhen)
  return fields
}

function buildAutoVocab(cards) {
  const vocab = new Set()
  const df = new Map()
  for (const c of cards) {
    const seen = new Set()
    for (const t of autoVocabFields(c)) {
      const v = normTerm(t)
      if (v && v.length <= 40 && !isStopTerm(v)) { vocab.add(v); seen.add(v) }
      for (const tok of segment(String(t ?? ''))) {
        const w = normTerm(tok)
        if (w.length >= 2 && w.length <= 40 && !isStopTerm(w)) { vocab.add(w); seen.add(w) }
      }
    }
    for (const t of seen) df.set(t, (df.get(t) || 0) + 1)
  }
  return { vocab, df }
}

// 输入：{ text, clues, limit }；返回去重后的线索数组（小写、最多 limit 个，默认 12）
export function extractClues(root, { text = '', clues, limit = 12, cards = null, vocabOnly = false } = {}) {
  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 30) : 12
  const collected = []
  const push = (value) => {
    const t = normTerm(value)
    if (!t || isStopTerm(t)) return
    collected.push(t)
  }
  // 调用方直接给的线索优先
  if (Array.isArray(clues)) for (const c of clues) push(c)
  else if (typeof clues === 'string') for (const c of clues.split(/[,，、;；\n]+/)) push(c)

  const termText = String(text ?? '')
  if (termText.trim()) {
    const pool = cards || loadCards(root).cards
    const auto = vocabOnly ? buildAutoVocab(pool) : null
    const vocab = auto ? auto.vocab : buildVocab(pool)
    // 自动召回：df 超过卡片总数 2%（至少 3 张）的泛词自动出局，不靠手写停用词
    const dfLimit = auto ? Math.max(5, Math.floor(pool.length * 0.02)) : Infinity
    const tooCommon = (t) => !!auto && (auto.df.get(t) || 0) > dfLimit
    const lower = normTerm(termText)
    // 词表里出现过的主题/人物/线索词，只要原文包含就算命中
    for (const v of vocab) {
      if (v && lower.includes(v) && !tooCommon(v)) push(v)
    }
    // 分词得到的新词（保留 2 字以上中文词或 2 位以上英文词）
    for (const tok of segment(termText)) {
      const t = normTerm(tok)
      if (!t) continue
      if (t.length >= 2 || /^[a-z][a-z0-9]*$/.test(t)) {
        if (!vocabOnly || (vocab.has(t) && !tooCommon(t))) push(t)
      }
    }
  }
  const out = cleanClues(collected).slice(0, max)
  if (vocabOnly) {
    // 自动召回门槛：至少两个独立线索，或一个 3 字以上的稀有/主题词；单个两字泛词静默
    const hasLong = out.some((t) => Array.from(t).length >= 3)
    if (out.length < 2 && !hasLong) return []
  }
  return out
}

// Step 12.1：明确的“给我画/生成一张图”与卡片的线索常常对不上——“画个自画像”里没有一个字
// 长在卡片词表上，“帮我画一张像素画”又会被“一张”这种量词带偏。这里只对明确的出图请求做
// 任务词扩展：换成馆里真有的线索（生图/绘画/可编辑…），把“想画”接到“该用哪样工具、哪条经验”。
// 不碰普通聊天；提到流程图/地图/代码画等非生图场景不扩展，以免硬推生成模型。
const DRAW_REQUEST_RE = /(?:画|绘制|绘)(?:个|一个|一张|一幅|张|幅|一下|出|成)|画(?:像素画|插画|头像|壁纸|设定图|立绘|表情包|图)|绘图|生图|出图|生成.{0,12}(?:图片|图像|图|画像|头像|壁纸|插画|立绘|表情包|设定图)|做(?:个|一个|一张|张|幅)?(?:头像|壁纸|立绘|插画|表情包|设定图|图)|来.{0,2}(?:张|幅|个).{0,8}(?:图|画|头像|壁纸)|改图|修图|重绘|\bp图\b|抠图|\b(?:draw|generate|create|make|paint)\b.{0,24}\b(?:image|picture|portrait|avatar|illustration|wallpaper|drawing)\b/i
const NON_GENERATIVE_DRAW_RE = /流程图|架构图|思维导图|统计图|折线图|柱状图|示意图|电路图|平面图|施工图|设计图|地图|图纸|甘特图|表格|图表|(?:用|拿|靠|以)?\s*(?:代码|python|pil|pillow|svg|canvas|matplotlib|ae|ps).{0,12}(?:画|绘|生成)/i

export function expandTaskClues(text) {
  const t = String(text ?? '')
  if (!t.trim() || NON_GENERATIVE_DRAW_RE.test(t) || !DRAW_REQUEST_RE.test(t)) return []
  // “可编辑”是那条「高精度交给千问」偏好卡的线索：不写死厂商名，也能把出图请求接到正确工具偏好。
  const clues = ['生图', '绘画', '可编辑']
  clues.push(/像素/.test(t) ? '像素' : '像素画')
  if (/改图|修图|重绘|抠图|\bp图\b/i.test(t)) clues.push('改图', '参考图')
  return cleanClues(clues)
}

/* ------------------------------------------------ 4.2 范围匹配 ---- */

function searchable(c) {
  return {
    clues: normTerm((c.clues || []).join(' ')),
    topic: normTerm(c.topic),
    title: normTerm(c.title),
    section: normTerm([c.section, c.tag, c.useWhen].join(' ')),
    body: normTerm([c.body, c.scene, c.source, c.notWhen].join(' ')),
  }
}

// 匹配：中文按子串；纯英文/数字按完整词边界（避免 "ok" 命中 "token"）
function hasTerm(field, term) {
  if (!field) return false
  if (/^[a-z0-9_]+$/.test(term)) {
    let from = 0
    while (true) {
      const i = field.indexOf(term, from)
      if (i < 0) return false
      const before = i === 0 ? '' : field[i - 1]
      const after = field[i + term.length] || ''
      if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) return true
      from = i + 1
    }
  }
  return field.includes(term)
}

// 返回 [{ card, hits, relevance }]；term 为空时返回全部卡片（relevance 0）
// strict=true（自动召回）：锚点只认自己的线索(clues)与主题(topic)，标题/正文里顺带出现不算；
// 知识卡额外认 title/section(含tag/useWhen)这些索引字段，与自动词表对齐；正文仍不算。
export function matchCards(cards, terms, { strict = false } = {}) {
  const ts = cleanClues((terms || []).map(normTerm).filter(Boolean))
  const matched = []
  if (ts.length === 0) {
    for (const card of cards) matched.push({ card, hits: [], relevance: 0 })
    return matched
  }
  const fields = cards.map((c) => searchable(c))
  const N = cards.length
  const idf = {}
  for (const t of ts) {
    let df = 0
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]
      const knowledgeTitle = strict && cards[i].kind === 'knowledge'
      const coreHit = hasTerm(f.clues, t) || hasTerm(f.topic, t)
        || (!strict && (hasTerm(f.title, t) || hasTerm(f.section, t)))
        || (knowledgeTitle && (hasTerm(f.title, t) || hasTerm(f.section, t)))
      if (coreHit || (!strict && hasTerm(f.body, t))) df += 1
    }
    idf[t] = Math.max(0.15, Math.log((N + 1) / (df + 1)))
  }
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i]
    const f = fields[i]
    const hits = []
    let relevance = 0
    for (const t of ts) {
      let r = 0
      if (hasTerm(f.clues, t)) r += 3
      if (hasTerm(f.topic, t)) r += 2.5
      const indexAllowed = !strict || card.kind === 'knowledge'
      if (indexAllowed) {
        if (hasTerm(f.title, t)) r += 2.2
        if (hasTerm(f.section, t)) r += 1.5
      }
      if (!strict && hasTerm(f.body, t)) r += 1.2
      if (r > 0) {
        hits.push(t)
        relevance += r * idf[t]
      }
    }
    if (hits.length > 0) matched.push({ card, hits, relevance: Math.round(relevance * 1000) / 1000 })
  }
  return matched
}

/* ------------------------------------------------ 4.5 用到账 ---- */

export function loadUsage(root) {
  const doc = readJson(root, PATHS.usage, null)
  if (doc === null) return emptyUsage()
  const v = validateUsage(doc)
  if (!v.ok) throw new Error('usage.json 字段不合法：' + v.errors.join('；'))
  return doc
}

export function saveUsage(root, doc) {
  const v = validateUsage(doc)
  if (!v.ok) throw new Error('usage.json 字段不合法：' + v.errors.join('；'))
  writeJsonAtomic(root, PATHS.usage, doc)
}

export function usageEntry(usage, id) {
  let e = usage.cards[id]
  if (!e) {
    e = { shown: 0, used: 0, lastShownAt: null, lastUsedAt: null, usedIn: [] }
    usage.cards[id] = e
  }
  if (!Array.isArray(e.usedIn)) e.usedIn = []
  return e
}

/* ------------------------------------------------ 4.3 综合排序 + 召回 ---- */

// 只排序不写盘：返回 { clues, top, matchedCount, activeCount, topK, warnings }
// requireClues=true 时线索为空返回空结果（自动召回用）；quotas=true 时按豁免/主题配额挑选
export function rankCards(root, { text = '', clues, topK, now = new Date(), cfg = DEFAULT_CONFIG, requireClues = false, cooldownMinutes = 0, quotas = false, diagnostics = false, mode = null } = {}) {
  const { cards: loadedCards, warnings } = loadCards(root)
  const modeCtx = readModeContext(root, mode)
  // MODE-2：先按归属过滤到当前模式可读的卡（并取该模式的生效文风），再抽词/匹配/算分/配额。
  // 这样工作卡在陪伴模式下不仅不出现在结果里，也不参与 bestRel、冷却与 top-k 名额。
  const cards = resolveReadableCards(root, loadedCards, { ctx: modeCtx })
  const effectiveCfg = { ...DEFAULT_CONFIG, ...cfg }
  const k = Number.isInteger(topK) && topK > 0 ? Math.min(topK, 20) : Math.max(1, Number(effectiveCfg.recallTopK) || 6)
  const clueLimit = Number.isInteger(effectiveCfg.recallClueLimit) && effectiveCfg.recallClueLimit > 0
    ? Math.min(effectiveCfg.recallClueLimit, 30) : 8
  const terms = extractClues(root, { text, clues, cards, limit: clueLimit, vocabOnly: quotas })
  if (terms.length === 0 && requireClues) {
    const base = { clues: [], top: [], matchedCount: 0, activeCount: cards.length, topK: k, warnings, ...(modeCtx.enabled ? { mode: modeCtx.mode, modeFilterOff: false } : {}) }
    if (diagnostics) {
      base.diagnostics = {
        ...modeContextDiagnostics(modeCtx),
        strict: !!quotas, clueLimit, minRelevance: Number(effectiveCfg.recallMinRelevance), cutoff: null, bestRelevance: null,
        cooldownMinutes, exemptQuota: Number(effectiveCfg.recallExemptQuota), topicQuota: Number(effectiveCfg.recallTopicQuota),
        counts: { active: cards.length, matched: 0, afterCutoff: 0, afterCooldown: 0, selected: 0 },
        belowCutoff: [], cooledDown: [], quotaSkipped: [], ranked: [], unmatched: [],
        note: '没有从这句话里抽出可用的线索词',
      }
    }
    return base
  }
  // 自动召回（quotas=true）走严格匹配：只认 clues/topic/title/section，正文里顺带出现不算命中
  const matchedAll = matchCards(cards, terms, { strict: quotas })
  let matched = matchedAll
  let cutoff = null
  let minRel = null
  let bestRel = 0
  let belowCutoff = []
  if (terms.length > 0) {
    bestRel = 0
    for (const m of matchedAll) if (m.relevance > bestRel) bestRel = m.relevance
    minRel = Number.isFinite(Number(effectiveCfg.recallMinRelevance)) ? Number(effectiveCfg.recallMinRelevance) : 0.3
    cutoff = Math.max(minRel, bestRel * 0.35)
    matched = matchedAll.filter((m) => m.relevance >= cutoff)
    if (diagnostics) belowCutoff = matchedAll.filter((m) => m.relevance < cutoff)
  }
  const usage = loadUsage(root)
  let cooledDown = []
  if (terms.length > 0 && cooldownMinutes > 0) {
    const cutoffMs = now.getTime() - cooldownMinutes * 60_000
    const beforeCooldown = matched
    matched = matched.filter(({ card }) => {
      const u = usage.cards[card.id]
      if (!u || !u.lastShownAt) return true
      const last = new Date(u.lastShownAt).getTime()
      return !(Number.isFinite(last) && last > cutoffMs)
    })
    if (diagnostics) {
      const kept = new Set(matched.map((m) => m.card.id))
      cooledDown = beforeCooldown.filter((m) => !kept.has(m.card.id)).map((m) => ({ ...m, lastShownAt: usage.cards[m.card.id]?.lastShownAt || null }))
    }
  }
  const matchedCount = matched.length
  // bestRel 是冷却/配额之前全体的最高相关度：既决定门槛，也统一量化所有候选的 tier。
  // 不能拿幸存者的最高分重算，否则冷却一张高分卡会悄悄改变其他卡的排序。
  const scored = matched.map(({ card, hits, relevance }) => {
    const score = compositeScore(card, usage.cards[card.id], now, effectiveCfg)
    const tier = bestRel > 0 ? Math.round((relevance / bestRel) * 10) : 0
    return { card, hits, relevance, score, exempt: !!card.exemptFlag, tier }
  })
  scored.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier
    if (a.exempt !== b.exempt) return a.exempt ? -1 : 1
    if (b.score.total !== a.score.total) return b.score.total - a.score.total
    if (b.card.weight !== a.card.weight) return b.card.weight - a.card.weight
    if (b.relevance !== a.relevance) return b.relevance - a.relevance
    return a.card.id.localeCompare(b.card.id)
  })
  let top = scored.slice(0, k)
  let quotaSkipped = []
  if (quotas && terms.length > 0 && scored.length > 0) {
    const exQuota = Number.isFinite(Number(effectiveCfg.recallExemptQuota)) ? Math.max(0, Math.floor(Number(effectiveCfg.recallExemptQuota))) : 2
    const tpQuota = Number.isFinite(Number(effectiveCfg.recallTopicQuota)) ? Math.max(0, Math.floor(Number(effectiveCfg.recallTopicQuota))) : 2
    const picked = []
    const topicCount = new Map()
    let exemptCount = 0
    for (const item of scored) {
      if (picked.length >= k) break
      if (item.exempt && exemptCount >= exQuota) {
        if (diagnostics) quotaSkipped.push({ ...item, reason: 'exempt-quota' })
        continue
      }
      const topic = (item.card.topic || item.card.section || '其他').trim().toLowerCase()
      const c = topicCount.get(topic) || 0
      if (c >= tpQuota) {
        if (diagnostics) quotaSkipped.push({ ...item, reason: 'topic-quota' })
        continue
      }
      picked.push(item)
      topicCount.set(topic, c + 1)
      if (item.exempt) exemptCount += 1
    }
    top = picked
  }
  const result = {
    clues: terms,
    top,
    matchedCount,
    activeCount: cards.length,
    topK: k,
    warnings,
    ...(modeCtx.enabled ? { mode: modeCtx.mode, modeFilterOff: false } : { modeFilterOff: true }),
  }
  if (diagnostics) {
    const pickedIds = new Set(top.map((it) => it.card.id))
    const skippedIds = new Set(quotaSkipped.map((it) => it.card.id))
    result.diagnostics = {
      ...modeContextDiagnostics(modeCtx),
      strict: !!quotas,
      clueLimit,
      minRelevance: minRel,
      cutoff: cutoff === null ? null : Math.round(cutoff * 1000) / 1000,
      bestRelevance: bestRel,
      cooldownMinutes,
      exemptQuota: Number(effectiveCfg.recallExemptQuota),
      topicQuota: Number(effectiveCfg.recallTopicQuota),
      counts: {
        active: cards.length,
        matched: matchedAll.length,
        afterCutoff: matched.filter ? matchedAll.filter((m) => m.relevance >= cutoff).length : matchedCount,
        afterCooldown: scored.length,
        selected: top.length,
      },
      belowCutoff,
      cooledDown,
      quotaSkipped,
      ranked: scored.map((it, i) => ({
        ...it,
        rank: i + 1,
        selected: pickedIds.has(it.card.id),
        skipped: skippedIds.has(it.card.id) ? (quotaSkipped.find((q) => q.card.id === it.card.id)?.reason || null) : (pickedIds.has(it.card.id) ? null : 'outside-selection'),
      })),
      unmatched: cards.filter((card) => !matchedAll.some((m) => m.card.id === card.id)),
    }
  }
  return result
}

// 召回并记 shown（展示计数），返回检索结果
// expandTasks=true（自动预召回与 memory_recall 用）：明确出图请求改用任务扩展线索，别被量词带偏。
export function recall(root, opts = {}) {
  const now = opts.now || new Date()
  const cfg = { ...DEFAULT_CONFIG, ...(opts.cfg || {}) }
  let rankOpts = { ...opts, now, cfg }
  if (opts.expandTasks && !opts.clues) {
    const taskClues = expandTaskClues(opts.text)
    if (taskClues.length > 0) rankOpts = { ...rankOpts, text: '', clues: taskClues }
  }
  const r = rankCards(root, rankOpts)
  if (r.top.length > 0) {
    const usage = loadUsage(root)
    const at = typeof now === 'string' ? now : now.toISOString()
    for (const item of r.top) {
      const e = usageEntry(usage, item.card.id)
      e.shown += 1
      e.lastShownAt = at
    }
    saveUsage(root, usage)
  }
  // 5.2 醒来/收工先翻：召回时一并带回 open 挂念（命中当前线索的排前面，只读不写盘）
  const terms = (r.clues || []).map(normTerm).filter(Boolean)
  const open = listPending(root, { status: 'open', limit: 100, now })
  const pendingMode = (r.mode === 'companion' || r.mode === 'work') ? r.mode : ((opts.mode === 'companion' || opts.mode === 'work') ? opts.mode : null)
  let foldedNotes = null
  if (pendingMode) {
    try { foldedNotes = foldNoteStyleRows(readNoteStyleRows(root)) } catch { foldedNotes = null }
  }
  const withMatch = open.map((p) => {
    const base = pendingView(p, now)
    const view = foldedNotes ? decoratePendingNote(root, base, pendingMode, foldedNotes) : base
    const hay = normTerm([view.title, view.body, (view.clues || []).join(' ')].join(' '))
    const hits = terms.filter((t) => hay.includes(t))
    return { ...view, matched: hits.length > 0, hits }
  })
  withMatch.sort((a, b) => (b.matched ? 1 : 0) - (a.matched ? 1 : 0))
  r.pendingOpen = withMatch.slice(0, 20)
  r.pendingOpenTotal = open.length
  return r
}

/* ------------------------------------------------ 4.5 用到记账 ---- */

export function markUsed(root, { cardId, conversationId, now = new Date(), mode = null } = {}, cfg = DEFAULT_CONFIG) {
  const id = String(cardId || '').trim()
  if (!id) throw new Error('cardId 必填')
  const conv = String(conversationId || '').trim()
  if (!conv) throw new Error('conversationId 必填（当前对话/会话 id，用于同对话同卡只算一次）')
  const usedMode = mode ? normalizeActiveMode(mode) : null
  const { cards, warnings } = loadCards(root)
  const card = cards.find((c) => c.id === id)
  if (!card) throw new Error(`找不到可用的长期卡片：${id}（只在 active 的锚点/知识里找）`)
  const usage = loadUsage(root)
  const at = typeof now === 'string' ? now : now.toISOString()
  const e = usageEntry(usage, id)
  if (e.usedIn.includes(conv)) {
    return { already: true, cardId: id, conversationId: conv, entry: e, second: secondWeight(e.used, { ...DEFAULT_CONFIG, ...cfg }), warnings, ...(usedMode ? { mode: usedMode } : {}) }
  }
  e.used += 1
  e.usedIn.push(conv)
  e.lastUsedAt = at
  saveUsage(root, usage)
  return { already: false, cardId: id, conversationId: conv, entry: e, second: secondWeight(e.used, { ...DEFAULT_CONFIG, ...cfg }), warnings, ...(usedMode ? { mode: usedMode } : {}) }
}

// 批量用到记账：一次调用给多张真正用上的卡各记 +1；同一对话同卡仍只算一次。
// 先校验全部 id 再一次写盘，避免有一张写错时前几张已经落账、留下一半。
export function markUsedMany(root, { cardIds, conversationId, now = new Date(), mode = null } = {}, cfg = DEFAULT_CONFIG) {
  const ids = [...new Set((Array.isArray(cardIds) ? cardIds : [cardIds]).map((x) => String(x || '').trim()).filter(Boolean))]
  if (!ids.length) throw new Error('cardId 必填（批量用 cardIds）')
  const conv = String(conversationId || '').trim()
  if (!conv) throw new Error('conversationId 必填（当前对话/会话 id，用于同对话同卡只算一次）')
  const usedMode = mode ? normalizeActiveMode(mode) : null
  const { cards, warnings } = loadCards(root)
  const known = new Set(cards.map((c) => c.id))
  const missing = ids.filter((id) => !known.has(id))
  if (missing.length) throw new Error(`找不到可用的长期卡片：${missing.join('、')}（只在 active 的锚点/知识里找）`)
  const usage = loadUsage(root)
  const at = typeof now === 'string' ? now : now.toISOString()
  const effectiveCfg = { ...DEFAULT_CONFIG, ...cfg }
  let changed = false
  const results = ids.map((id) => {
    const e = usageEntry(usage, id)
    if (e.usedIn.includes(conv)) {
      return { already: true, cardId: id, conversationId: conv, entry: e, second: secondWeight(e.used, effectiveCfg) }
    }
    e.used += 1
    e.usedIn.push(conv)
    e.lastUsedAt = at
    changed = true
    return { already: false, cardId: id, conversationId: conv, entry: e, second: secondWeight(e.used, effectiveCfg) }
  })
  if (changed) saveUsage(root, usage)
  return { results, conversationId: conv, warnings, ...(usedMode ? { mode: usedMode } : {}) }
}

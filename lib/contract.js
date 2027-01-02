// 数据约定：路径、字段、权重与衰减公式（Step 1 地基）
// 所有读写都以 D:\yu-memory-beta 为默认根；数据根之外不在此模块处理。

export const SCHEMA_VERSION = 1

export const DEFAULT_CONFIG = Object.freeze({
  root: 'D:\\yu-memory-beta',
  useBonus: 0.2,      // 真用上一次：第二权重 +0.2
  useCap: 2,          // 第二权重封顶 +2
  decayDays: 7,       // 每 7 天没被用到
  decayStep: 0.1,     // 衰减 -0.1
  decayCap: 0.4,      // 最多衰减 -0.4（30 天）
  demoteDays: 7,      // 候选 7 天没被选中 → 降权沉底
  journalRetainDays: 7, // 小账本只保留最近 N 天（含今天），超期先初筛登记再清理原文
  recallTopK: 6,      // 默认每次最多取 6 张卡片全文
  recallClueLimit: 8,        // 每轮最多抓取的线索词数（停用词/单字已过滤）
  recallMinRelevance: 0.3,   // 相关度下限（低于它视为没命中）
  recallExemptQuota: 2,      // 自动召回最多放几张 w5 豁免卡
  recallTopicQuota: 2,       // 自动召回同主题最多几张
  recallCooldownMinutes: 30, // 自动召回冷却：刚展示过的卡 30 分钟内不再自动推
  recallEngine: 'keyword',    // keyword=旧关键词；vector=本地BGE语义索引
  vectorMinSimilarity: 0.45,  // 向量基本相关性地板（不是拒答闸门）
  vectorFallback: 'keyword',  // 向量不可用时回退关键词（off=报错）
  autoOrganize: true, // 强制自动化：定时/启动自动初筛、超期降权、权重刷新
  autoRecall: true,   // 强制自动化：每轮回复前自动召回并注入上下文
  eveningHour: 22,    // 晚间初筛开始的小时（22:30）
  reviewGapHours: 6,  // 间隔复核：距上一条真人消息超过多少小时就自动唤起复核（不设上限；0 关闭）
})

export function normalizeConfig(config = {}) {
  const c = { ...DEFAULT_CONFIG }
  if (config && typeof config === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (config[key] !== undefined && config[key] !== null) c[key] = config[key]
    }
  }
  if (typeof c.root !== 'string' || !c.root.trim()) throw new Error('config.root 必须是非空路径')
  for (const key of ['useBonus', 'useCap', 'decayDays', 'decayStep', 'decayCap', 'demoteDays', 'journalRetainDays', 'recallTopK', 'recallClueLimit', 'recallMinRelevance', 'recallExemptQuota', 'recallTopicQuota', 'recallCooldownMinutes', 'eveningHour', 'reviewGapHours']) {
    c[key] = Number(c[key])
    if (!Number.isFinite(c[key]) || c[key] < 0) throw new Error(`config.${key} 必须是非负数字`)
  }
  if (c.recallTopK < 1) c.recallTopK = 1
  if (c.recallClueLimit < 1) c.recallClueLimit = 1
  if (c.eveningHour > 23) c.eveningHour = 23
  if (c.reviewGapHours > 87600) c.reviewGapHours = 87600
  c.journalRetainDays = Math.floor(c.journalRetainDays)
  if (c.journalRetainDays < 1) c.journalRetainDays = 1
  if (c.journalRetainDays > 365) c.journalRetainDays = 365
  c.autoOrganize = c.autoOrganize !== false
  c.autoRecall = c.autoRecall !== false
  if (!['keyword', 'vector'].includes(c.recallEngine)) c.recallEngine = 'keyword'
  if (!['keyword', 'off'].includes(c.vectorFallback)) c.vectorFallback = 'keyword'
  c.vectorMinSimilarity = Number(c.vectorMinSimilarity)
  if (!Number.isFinite(c.vectorMinSimilarity)) c.vectorMinSimilarity = 0.45
  c.vectorMinSimilarity = Math.max(-1, Math.min(1, c.vectorMinSimilarity))
  return c
}

// 数据根下的相对路径（统一用正斜杠，写盘时交给 path.resolve）
export const PATHS = Object.freeze({
  manifest: 'manifest.json',
  candidatesDir: 'candidates',              // candidates/YYYY-MM-DD.jsonl
  journalDir: 'journal',                    // journal/YYYY-MM-DD.md
  collectDir: 'collect',                    // collect/YYYY-MM-DD.jsonl
  pending: 'pending/pending.jsonl',         // 挂念账：append-only，按 id 取最后一条
  anchorsDir: 'anchors',                    // anchors/<id>.md
  knowledgeEntriesDir: 'knowledge/entries', // knowledge/entries/<id>.md
  usage: 'usage/usage.json',                // 用到账
  weights: 'usage/weights.json',            // 权重账本（派生：用到计数/上次使用/综合分/豁免/沉底，可原子重算）
  consolidationLogDir: 'logs/consolidation',// logs/consolidation/YYYY-MM-DD.jsonl
  maintenanceLogDir: 'logs/maintenance',    // logs/maintenance/YYYY-MM-DD.jsonl（旧卡维护账）
  migrationLogDir: 'logs/migrations',       // logs/migrations/YYYY-MM-DD.jsonl（结构升级账）
  historyCardsDir: 'history/cards',         // history/cards/<cardId>/<时间>-<动作>.md（改前原文）
  clusters: 'index/clusters.json',          // 簇摘要索引
  cues: 'index/cues.json',                  // 线索/关键词索引
  backupsDir: 'backups',                    // 更新前快照与每晚备份
  config: 'config.json',                    // 面板可调阈值/开关（覆盖插件初始配置）
  visualCardsDir: 'visual/cards',           // MM-1 派生画面卡（只存摘要/原图指针，不复制原图）
})

export const REQUIRED_DIRS = Object.freeze([
  PATHS.candidatesDir,
  PATHS.journalDir,
  PATHS.collectDir,
  'pending',
  PATHS.anchorsDir,
  PATHS.knowledgeEntriesDir,
  'usage',
  PATHS.consolidationLogDir,
  PATHS.maintenanceLogDir,
  PATHS.migrationLogDir,
  PATHS.historyCardsDir,
  'index',
  PATHS.backupsDir,
  PATHS.visualCardsDir,
])

export const CANDIDATE_STATUS = Object.freeze(['candidate', 'promoted', 'demoted', 'dropped'])
export const PENDING_STATUS = Object.freeze(['open', 'closed'])
export const PENDING_INTENT_STATES = Object.freeze(['waiting', 'needs_info', 'ready', 'done', 'void'])
export const PENDING_REPEAT = Object.freeze(['once', 'daily', 'weekly'])
export const COLLECT_STATUS = Object.freeze(['queued', 'reviewed', 'archived'])
export const TONES = Object.freeze(['笑', '认真', '生气', '无奈', '撒娇'])
export const EXEMPT_REASONS = Object.freeze(['promise', 'redline', 'weight5', 'identity'])

const ID_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5_-]{0,79}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/

export function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function err(list, msg) {
  list.push(msg)
}

function checkId(obj, key, list) {
  if (typeof obj[key] !== 'string' || !ID_RE.test(obj[key])) err(list, `${key} 必须是合法 id（字母/数字/中文/下划线/连字符，1-80 字符）`)
}

function checkString(obj, key, list, { optional = false, nonEmpty = false } = {}) {
  const v = obj[key]
  if (v === undefined || v === null) {
    if (!optional) err(list, `${key} 缺失`)
    return
  }
  if (typeof v !== 'string') {
    err(list, `${key} 必须是字符串`)
    return
  }
  if (nonEmpty && !v.trim()) err(list, `${key} 不能为空`)
}

function checkDate(obj, key, list, { optional = false } = {}) {
  const v = obj[key]
  if (v === undefined || v === null) {
    if (!optional) err(list, `${key} 缺失`)
    return
  }
  if (typeof v !== 'string' || !ISO_RE.test(v)) err(list, `${key} 必须是 ISO 日期/时间字符串`)
}

function result(list) {
  return { ok: list.length === 0, errors: list }
}

// 候选卡：candidates/YYYY-MM-DD.jsonl 的一行（同一 id 后者覆盖前者）
export function validateCandidate(rec) {
  const list = []
  if (!isPlainObject(rec)) return { ok: false, errors: ['候选卡必须是对象'] }
  checkId(rec, 'id', list)
  checkString(rec, 'eventId', list, { nonEmpty: true })
  if (!CANDIDATE_STATUS.includes(rec.status)) err(list, `status 必须是 ${CANDIDATE_STATUS.join('/')} 之一`)
  checkString(rec, 'title', list, { nonEmpty: true })
  checkString(rec, 'body', list, { nonEmpty: true })
  checkString(rec, 'source', list, { nonEmpty: true })
  checkString(rec, 'scene', list, { optional: true })
  checkString(rec, 'topic', list, { optional: true })
  // 工作教训/知识卡胚子（v0.24）：仍是普通候选，只是多带一份可直接转正成知识条目的骨架。
  if (rec.kindHint !== undefined && rec.kindHint !== '' && !['anchor', 'knowledge'].includes(rec.kindHint)) err(list, 'kindHint 必须是 anchor / knowledge 或空')
  for (const key of ['section', 'tag', 'useWhen', 'notWhen', 'content', 'evidence', 'lessonStatus']) {
    checkString(rec, key, list, { optional: true })
  }
  if (rec.clues !== undefined && (!Array.isArray(rec.clues) || rec.clues.some((x) => typeof x !== 'string'))) err(list, 'clues 必须是字符串数组')
  if (rec.weightHint !== undefined && (!Number.isInteger(rec.weightHint) || rec.weightHint < 1 || rec.weightHint > 5)) err(list, 'weightHint 必须是 1-5 的整数')
  if (rec.weight !== undefined && (!Number.isInteger(rec.weight) || rec.weight < 1 || rec.weight > 5)) err(list, 'weight 必须是 1-5 的整数')
  if (rec.tone !== undefined && rec.tone !== '' && !TONES.includes(rec.tone)) err(list, `tone 必须是 ${TONES.join('/')} 或空`)
  checkDate(rec, 'createdAt', list)
  checkDate(rec, 'updatedAt', list)
  if (rec.promotedRef !== undefined && typeof rec.promotedRef !== 'string') err(list, 'promotedRef 必须是字符串')
  checkDate(rec, 'demotedAt', list, { optional: true })
  // MEM-2（v0.34）情感峰值轻标记：只是复核时的标签，不是情绪打分，不进任何事实判断。
  if (rec.emotionalPeak !== undefined && typeof rec.emotionalPeak !== 'boolean') err(list, 'emotionalPeak 必须是 true/false')
  if (rec.peakWhy !== undefined) {
    checkString(rec, 'peakWhy', list, { optional: true })
    if (typeof rec.peakWhy === 'string' && rec.peakWhy.length > 120) err(list, 'peakWhy 最多 120 字')
  }
  checkDate(rec, 'peakMarkedAt', list, { optional: true })
  if (rec.emotionalPeak === true && !String(rec.peakWhy || '').trim()) err(list, '标了 emotionalPeak=true 就必须写一句 peakWhy（为何要紧）')
  return result(list)
}

// 小账本：journal/YYYY-MM-DD.md 追加行，这里校验结构化入参
export function validateJournalEntry(rec) {
  const list = []
  if (!isPlainObject(rec)) return { ok: false, errors: ['小账本条目必须是对象'] }
  checkString(rec, 'eventId', list, { nonEmpty: true })
  checkString(rec, 'source', list, { nonEmpty: true })
  checkString(rec, 'text', list, { nonEmpty: true })
  checkDate(rec, 'at', list)
  return result(list)
}

// 收料：collect/YYYY-MM-DD.jsonl
export function validateCollect(rec) {
  const list = []
  if (!isPlainObject(rec)) return { ok: false, errors: ['收料记录必须是对象'] }
  checkId(rec, 'id', list)
  checkString(rec, 'title', list, { nonEmpty: true })
  checkString(rec, 'source', list, { nonEmpty: true })
  checkString(rec, 'summary', list, { optional: true })
  checkString(rec, 'kind', list, { optional: true })
  if (!COLLECT_STATUS.includes(rec.status)) err(list, `status 必须是 ${COLLECT_STATUS.join('/')} 之一`)
  checkDate(rec, 'addedAt', list)
  checkDate(rec, 'updatedAt', list)
  if (rec.clues !== undefined && (!Array.isArray(rec.clues) || rec.clues.some((x) => typeof x !== 'string'))) err(list, 'clues 必须是字符串数组')
  return result(list)
}

// 挂念账：pending/pending.jsonl（同一 id 后者覆盖前者，用于 open→closed）
export function validatePending(rec) {
  const list = []
  if (!isPlainObject(rec)) return { ok: false, errors: ['挂念记录必须是对象'] }
  checkId(rec, 'id', list)
  checkString(rec, 'title', list, { nonEmpty: true })
  checkString(rec, 'body', list, { optional: true })
  if (!PENDING_STATUS.includes(rec.status)) err(list, `status 必须是 ${PENDING_STATUS.join('/')} 之一`)
  checkString(rec, 'sourceEventId', list, { nonEmpty: true })
  if (rec.clues !== undefined && (!Array.isArray(rec.clues) || rec.clues.some((x) => typeof x !== 'string'))) err(list, 'clues 必须是字符串数组')
  checkDate(rec, 'openedAt', list)
  checkDate(rec, 'updatedAt', list)
  // PM-1 薄版（v0.32）：挂念的可选时机 / 证据 / 状态 / 提醒是否发出。旧记录没有这些字段，全部可选。
  for (const key of ['remindAt', 'expireAt', 'remindedAt']) checkDate(rec, key, list, { optional: true })
  if (rec.intentState !== undefined && !PENDING_INTENT_STATES.includes(rec.intentState)) err(list, `intentState 必须是 ${PENDING_INTENT_STATES.join('/')} 之一`)
  if (rec.repeat !== undefined && !PENDING_REPEAT.includes(rec.repeat)) err(list, `repeat 必须是 ${PENDING_REPEAT.join('/')} 之一`)
  for (const key of ['evidence', 'resultEvidence', 'voidReason']) checkString(rec, key, list, { optional: true })
  if (rec.remindCount !== undefined && (!Number.isInteger(rec.remindCount) || rec.remindCount < 0)) err(list, 'remindCount 必须是非负整数')
  if (rec.status === 'closed') {
    checkDate(rec, 'closedAt', list)
    checkString(rec, 'result', list, { nonEmpty: true })
  }
  return result(list)
}

// 用到账（usage/usage.json）
export function emptyUsage() {
  return { version: SCHEMA_VERSION, cards: {} }
}

export function validateUsage(doc) {
  const list = []
  if (!isPlainObject(doc)) return { ok: false, errors: ['usage 必须是对象'] }
  if (doc.version !== SCHEMA_VERSION) err(list, `usage.version 必须是 ${SCHEMA_VERSION}`)
  if (!isPlainObject(doc.cards)) err(list, 'usage.cards 必须是对象')
  else {
    for (const [id, u] of Object.entries(doc.cards)) {
      if (!isPlainObject(u)) { err(list, `usage.cards.${id} 必须是对象`); continue }
      for (const k of ['shown', 'used']) {
        if (!Number.isInteger(u[k]) || u[k] < 0) err(list, `usage.cards.${id}.${k} 必须是非负整数`)
      }
      if (u.lastShownAt !== null && typeof u.lastShownAt === 'string' && !ISO_RE.test(u.lastShownAt)) err(list, `usage.cards.${id}.lastShownAt 格式不对`)
      if (u.lastUsedAt !== null && typeof u.lastUsedAt === 'string' && !ISO_RE.test(u.lastUsedAt)) err(list, `usage.cards.${id}.lastUsedAt 格式不对`)
      if (u.usedIn !== undefined && (!Array.isArray(u.usedIn) || u.usedIn.some((x) => typeof x !== 'string'))) err(list, `usage.cards.${id}.usedIn 必须是字符串数组`)
    }
  }
  return result(list)
}

// 巩固日志：logs/consolidation/YYYY-MM-DD.jsonl
export function validateConsolidationLog(rec) {
  const list = []
  if (!isPlainObject(rec)) return { ok: false, errors: ['巩固日志必须是对象'] }
  checkId(rec, 'id', list)
  checkDate(rec, 'at', list)
  checkString(rec, 'action', list, { nonEmpty: true })
  checkString(rec, 'candidateId', list, { optional: true })
  checkString(rec, 'cardId', list, { optional: true })
  checkString(rec, 'note', list, { optional: true })
  return result(list)
}

export function dayStamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function candidateFilePath(date = new Date()) {
  return `${PATHS.candidatesDir}/${dayStamp(date)}.jsonl`
}

export function collectFilePath(date = new Date()) {
  return `${PATHS.collectDir}/${dayStamp(date)}.jsonl`
}

export function journalFilePath(date = new Date()) {
  return `${PATHS.journalDir}/${dayStamp(date)}.md`
}

export function consolidationLogPath(date = new Date()) {
  return `${PATHS.consolidationLogDir}/${dayStamp(date)}.jsonl`
}

// 豁免判定（Step 6.4）：承诺、雷点、weight 5、身份类（名字/称呼/关系/自我认知等）
// 返回豁免原因（promise/redline/weight5/identity 等），不在豁免名单里返回 null
const IDENTITY_RE = /身份|名字|称呼|关系|自我认知|家人|名字由来/
export function exemptReason(card = {}) {
  if (!card || typeof card !== 'object') return null
  if (card.exempt === true) return 'listed'
  if (typeof card.exempt === 'string' && card.exempt !== '' && card.exempt !== 'none' && card.exempt !== 'false') {
    return card.exempt
  }
  if (Array.isArray(card.exemptReasons) && card.exemptReasons.length > 0) {
    return String(card.exemptReasons[0])
  }
  if (card.weight === 5) return 'weight5'
  if (IDENTITY_RE.test(String(card.topic || ''))) return 'identity'
  return null
}
export function isExempt(card = {}) {
  return exemptReason(card) !== null
}

// 第二权重：真用上一次 +useBonus，封顶 useCap
export function secondWeight(used, cfg = DEFAULT_CONFIG) {
  const n = Number.isInteger(used) && used > 0 ? used : 0
  return Math.min(cfg.useCap, Math.round(n * cfg.useBonus * 100) / 100)
}

// 衰减：按上次使用（或创建）时间，每 decayDays 天 -decayStep，封顶 decayCap；豁免为 0
export function decayWeight({ lastUsedAt, createdAt }, now = new Date(), cfg = DEFAULT_CONFIG, card = null) {
  if (card && isExempt(card)) return 0
  const base = lastUsedAt || createdAt
  const t = base ? new Date(base).getTime() : NaN
  if (!Number.isFinite(t)) return 0
  const days = (now.getTime() - t) / 86400000
  if (days < cfg.decayDays) return 0
  const steps = Math.floor(days / cfg.decayDays)
  return -Math.min(cfg.decayCap, Math.round(steps * cfg.decayStep * 100) / 100)
}

// 综合分（只在检索时临时计算，不写回卡片）
export function compositeScore(card, usageEntry, now = new Date(), cfg = DEFAULT_CONFIG) {
  const w = Number(card.weight) || 0
  const second = secondWeight(usageEntry?.used ?? 0, cfg)
  const decay = decayWeight(
    { lastUsedAt: usageEntry?.lastUsedAt || null, createdAt: card.createdAt || card.created || null },
    now,
    cfg,
    card,
  )
  return { first: w, second, decay, total: Math.round((w + second + decay) * 100) / 100 }
}

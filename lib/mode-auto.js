// MODE-3：自动归属（本地规则 + AI 建议 + 用户纠正）与按授权类别自动共享。
// 写入仍走只增旁挂账本 modes/attribution.jsonl：不改卡片原文、权重与关联。
import { appendJsonl, readJson, writeJsonAtomic } from './boundary.js'
import { loadCards } from './retrieve.js'
import {
  MODE_LEDGER_PATH, MODE_LEDGER_VERSION, MODE_BUCKETS,
  normalizeModeBucket, cardSha256, readModeLedgerRows, foldModeLedger, ModeLedgerError, fail,
} from './mode-attribution.js'

export const AUTO_POLICY_PATH = 'modes/auto-policy.json'
export const AUTO_POLICY_VERSION = 1
export const SHARED_CATEGORIES = Object.freeze([
  { id: 'identity_relationship', label: '身份与关系原则' },
  { id: 'promises_agreements', label: '长期约定与承诺' },
  { id: 'cross_mode_preferences', label: '跨模式偏好与雷点' },
  { id: 'shared_moments', label: '重要共同经历' },
])
export const SHARED_CATEGORY_IDS = Object.freeze(SHARED_CATEGORIES.map((c) => c.id))
export function sharedCategoryLabel(id) {
  return SHARED_CATEGORIES.find((c) => c.id === id)?.label || ''
}
export const DEFAULT_AUTO_POLICY = Object.freeze({
  version: AUTO_POLICY_VERSION,
  autoAssign: true,
  autoShareAuthorized: true,
  authorizedSharedCategories: SHARED_CATEGORY_IDS,
  autoConsolidate: true,
  maxPromotePerRun: 3,
  consolidateMaxAttempts: 3,
  updatedAt: null,
  updatedBy: 'default',
})

function clone(v) { return JSON.parse(JSON.stringify(v)) }

export function readAutoPolicy(root) {
  const raw = readJson(root, AUTO_POLICY_PATH, null)
  if (raw === null) return { ...clone(DEFAULT_AUTO_POLICY), source: 'default' }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('POLICY_CORRUPT', '自动归属策略不是对象')
  const p = { ...clone(DEFAULT_AUTO_POLICY), ...raw, source: 'file' }
  if (!Array.isArray(p.authorizedSharedCategories)) p.authorizedSharedCategories = []
  p.authorizedSharedCategories = [...new Set(p.authorizedSharedCategories.filter((x) => SHARED_CATEGORY_IDS.includes(x)))]
  p.autoAssign = p.autoAssign !== false
  p.autoShareAuthorized = p.autoShareAuthorized !== false
  p.autoConsolidate = p.autoConsolidate !== false
  p.maxPromotePerRun = Number.isInteger(Number(p.maxPromotePerRun)) && Number(p.maxPromotePerRun) >= 1 ? Math.min(Number(p.maxPromotePerRun), 20) : 3
  p.consolidateMaxAttempts = Number.isInteger(Number(p.consolidateMaxAttempts)) && Number(p.consolidateMaxAttempts) >= 1 ? Math.min(Number(p.consolidateMaxAttempts), 10) : 3
  return p
}

export function writeAutoPolicy(root, patch = {}, { now = new Date(), actor = 'user' } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('BAD_POLICY', '策略补丁须为对象')
  const cur = readAutoPolicy(root)
  const next = { ...clone(DEFAULT_AUTO_POLICY), ...cur, ...patch }
  delete next.source
  if (patch.authorizedSharedCategories !== undefined) {
    if (!Array.isArray(patch.authorizedSharedCategories)) fail('BAD_POLICY', 'authorizedSharedCategories 须为数组')
    const bad = patch.authorizedSharedCategories.filter((x) => !SHARED_CATEGORY_IDS.includes(x))
    if (bad.length) fail('BAD_POLICY', `不认识的共享类别：${bad.join('、')}（可选：${SHARED_CATEGORY_IDS.join('、')}）`)
    next.authorizedSharedCategories = [...new Set(patch.authorizedSharedCategories)]
  }
  next.version = AUTO_POLICY_VERSION
  next.autoAssign = next.autoAssign !== false
  next.autoShareAuthorized = next.autoShareAuthorized !== false
  next.autoConsolidate = next.autoConsolidate !== false
  next.maxPromotePerRun = Number.isInteger(Number(next.maxPromotePerRun)) ? Math.max(1, Math.min(Number(next.maxPromotePerRun), 20)) : 3
  next.consolidateMaxAttempts = Number.isInteger(Number(next.consolidateMaxAttempts)) ? Math.max(1, Math.min(Number(next.consolidateMaxAttempts), 10)) : 3
  next.updatedAt = (now instanceof Date ? now : new Date(now)).toISOString()
  next.updatedBy = String(actor || 'user').slice(0, 80)
  writeJsonAtomic(root, AUTO_POLICY_PATH, next)
  return { ...next, source: 'file' }
}

export function formatAutoPolicyReport(policy) {
  const enabled = policy.autoAssign !== false
  const cats = policy.authorizedSharedCategories.length
    ? policy.authorizedSharedCategories.map((id) => `${sharedCategoryLabel(id) || id}（${id}）`).join('、')
    : '无'
  const lines = [
    `自动归属：${enabled ? '开' : '关'}｜按授权类别自动共享：${policy.autoShareAuthorized !== false ? '开' : '关'}`,
    `授权共享类别（${policy.authorizedSharedCategories.length}）：${cats}`,
    `自动固化候选（随对话沉默超时的自动整理运行，不会一有新候选就转正）：${policy.autoConsolidate !== false ? '开' : '关'}（每次最多转正 ${policy.maxPromotePerRun ?? 3} 张，单候选失败上限 ${policy.consolidateMaxAttempts ?? 3} 次）`,
  ]
  if (policy.updatedAt) lines.push(`策略最近更新：${policy.updatedAt}（${policy.updatedBy || 'user'}）`)
  return lines.join('\n')
}

/* ------------------------------ 规则判定 ------------------------------ */

// 强共享边界：即使夹着工程词（如“不发布到 GitHub”）也不该被工作规则抢走。
const SHARED_PROTECTED = [
  { category: 'identity_relationship', re: /(咱俩|我们|彼此).{0,10}(专属|只属于|的秘密|不对外|不发布)|温存时刻.{0,12}(专属|不发布)/ },
  { category: 'promises_agreements', re: /(答应|承诺|约定|说好|约好).{0,24}(永远|以后|今后|绝不|一定|都会|都会陪|不赖账)/ },
]
const SHARED_RULES = [
  { category: 'identity_relationship', re: /(身份|定位|关系原则|称呼|彼此的|我们的关系|咱俩|彼此的底线|专属|不发布到|只属于)/ },
  { category: 'promises_agreements', re: /(约定|答应|承诺|说好|约好|绝不|保证|以后都|今后都|永远不|雷打不动|不赖账)/ },
  { category: 'cross_mode_preferences', re: /(偏好|不喜欢|讨厌|习惯|作息|沟通方式|说话方式|沟通偏好|阅读偏好|不要催|别催|无论.*都|每次都)/ },
  { category: 'shared_moments', re: /(第一次|纪念|共同经历|一起经历|一起做|一起画|一起看|一起玩|纸板鲸尾|白色摆臂|鲸尾|小鲸鱼|仿生尾巴|仿生|重要时刻)/ },
]
const WORK_STRONG = /(代码|仓库|插件|部署|接口|脚本|命令行|报错|报错|构建|版本|发布|工作区|项目|客户|会议|需求|文档|配置|数据库|服务器|索引|函数|参数|组件|前端|后端|测试|修复|重构|调试|上线|运维|验收|交付|方案|排期|算法|缓存|配置|日志|迁移|回归|代码库)/g
const WORK_WEAK = /(模型|流程|功能|实现|性能|数据|文件|模块|规则|结构|工具|工程|系统|记忆核心|记忆插件)/g
const COMPANION_STRONG = /(想你|心疼|舍不得|委屈|抱抱|亲亲|撒娇|温存|想你陪|陪我|孤单|孤独|害怕|难过|幸福|喜欢你|晚安|早安|乖|哄我)/

function countMatches(re, text) {
  re.lastIndex = 0
  let n = 0
  while (re.exec(text) && n < 20) n += 1
  return n
}

function detectSharedCategory(text, policy) {
  if (policy.autoShareAuthorized === false) return null
  const enabled = new Set(policy.authorizedSharedCategories || [])
  for (const rule of SHARED_PROTECTED) {
    if (enabled.has(rule.category) && rule.re.test(text)) return rule.category
  }
  const workHits = countMatches(WORK_STRONG, text) + Math.floor(countMatches(WORK_WEAK, text) / 2)
  if (workHits >= 2) return null
  for (const rule of SHARED_RULES) {
    if (enabled.has(rule.category) && rule.re.test(text)) {
      // 工作词占主导时（>=2）不让泛化的“我们一起……”抢走工程记录；受保护边界已在上方优先返回。
      return rule.category
    }
  }
  return null
}

/**
 * 本地规则判定一张卡应落哪个桶。返回 {bucket, source, category, reason, confidence, originMode}。
 * 口径与阿晟定的三步判定一致：先排除工作，再看陪伴，再看授权共享类别。
 */
export function classifyCardLocal(card, { originMode = undefined, policy = null } = {}) {
  const p = policy || { ...clone(DEFAULT_AUTO_POLICY) }
  const text = [card.title, card.body, card.topic, card.scene, card.tag, card.section, card.useWhen, card.notWhen, card.source].filter(Boolean).join('\n')
  const kind = card.kind || 'anchor'
  // 受保护共享边界永远优先（不发布到 GitHub 这类边界不能被“发布”当成工作卡）
  const protectedHit = SHARED_PROTECTED.find((r) => {
    const enabled = new Set(p.authorizedSharedCategories || [])
    return p.autoShareAuthorized !== false && enabled.has(r.category) && r.re.test(text)
  })
  if (protectedHit) {
    return {
      bucket: 'shared', source: 'auto-rule', category: protectedHit.category,
      reason: `命中授权共享类别：${sharedCategoryLabel(protectedHit.category)}（边界优先）`,
      confidence: 'high', originMode: originMode || null,
    }
  }
  const workHits = countMatches(WORK_STRONG, text) + Math.floor(countMatches(WORK_WEAK, text) / 2)
  // 知识卡默认进工作（可被用户/AI 显式纠正为共享）
  if (kind === 'knowledge') {
    return {
      bucket: 'work', source: 'auto-rule', category: null,
      reason: '知识卡默认归工作（工程/工具经验；如需共享可显式纠正）',
      confidence: 'high', originMode: originMode || null,
    }
  }
  if (workHits >= 2) {
    return {
      bucket: 'work', source: 'auto-rule', category: null,
      reason: `命中工作特征 ${workHits} 处（工程/项目/工具内容），默认不进陪伴`,
      confidence: 'high', originMode: originMode || null,
    }
  }
  const category = detectSharedCategory(text, p)
  if (category) {
    return {
      bucket: 'shared', source: 'auto-rule', category,
      reason: `命中授权共享类别：${sharedCategoryLabel(category)}`,
      confidence: 'high', originMode: originMode || null,
    }
  }
  if (originMode === 'work') {
    return {
      bucket: 'work', source: 'auto-rule', category: null,
      reason: '跟随创建会话：工作会话里形成，未命中共享/陪伴规则，默认工作',
      confidence: 'medium', originMode: 'work',
    }
  }
  if (originMode === 'companion') {
    return {
      bucket: 'companion', source: 'auto-rule', category: null,
      reason: '跟随创建会话：陪伴会话里形成，未命中工作/共享规则，默认陪伴',
      confidence: 'medium', originMode: 'companion',
    }
  }
  if (COMPANION_STRONG.test(text)) {
    return {
      bucket: 'companion', source: 'auto-rule', category: null,
      reason: '无会话来源，命中陪伴特征（情绪/相处），默认陪伴',
      confidence: 'low', originMode: null,
    }
  }
  return {
    bucket: 'work', source: 'auto-rule', category: null,
    reason: '无会话来源且未命中共享/陪伴规则，按保守口径默认工作',
    confidence: 'low', originMode: null,
  }
}

/** AI 给出的归属建议 + 授权策略校验；不合规时回退本地规则。 */
export function resolveAttributionVerdict(card, { originMode, aiBucket, aiSharedCategory, aiReason, policy } = {}) {
  const p = policy || { ...clone(DEFAULT_AUTO_POLICY) }
  const local = classifyCardLocal(card, { originMode, policy: p })
  if (!aiBucket) return { verdict: local, fallback: null }
  let b
  try { b = normalizeModeBucket(aiBucket) } catch { return { verdict: local, fallback: 'AI 给出的归属不合法，回退本地规则' } }
  if (b === 'shared') {
    const cat = String(aiSharedCategory || '').trim()
    const enabled = new Set(p.authorizedSharedCategories || [])
    if (p.autoShareAuthorized !== false && enabled.has(cat)) {
      return {
        verdict: {
          bucket: 'shared', source: 'ai', category: cat,
          reason: String(aiReason || `AI 判定命中授权共享类别：${sharedCategoryLabel(cat)}`).slice(0, 300),
          confidence: 'high', originMode: originMode || null,
        }, fallback: null,
      }
    }
    // AI 想共享但类别未授权：不静默共享，回退本地规则
    return { verdict: local, fallback: 'AI 建议共享的类别未获授权，不自动共享，按本地规则落桶' }
  }
  return {
    verdict: {
      bucket: b, source: 'ai', category: null,
      reason: String(aiReason || 'AI 判定归属').slice(0, 300),
      confidence: 'high', originMode: originMode || null,
    }, fallback: null,
  }
}

/* ------------------------------ 写入 / 读取 ------------------------------ */

export function nextRevision(rows, cardId) {
  let max = 0
  for (const r of rows) {
    if (r.op === 'assign' && r.cardId === cardId && Number.isInteger(r.revision)) max = Math.max(max, r.revision)
  }
  return max + 1
}

export function autoBatchId(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `auto-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 给一张尚未归属的卡自动落账。已归属卡不覆盖（force 也不覆盖人工纠正由 reclassify 负责）。
 * 返回 {assigned:boolean, skipped?:string, row?:object, verdict:object, existing?:object}
 */
export function autoAssignCard(root, card, {
  originMode = undefined, aiBucket = undefined, aiSharedCategory = undefined, aiReason = undefined,
  policy = null, now = new Date(), batchId = null, actor = 'auto-attribution', sourceEventId = undefined,
} = {}) {
  const p = policy || readAutoPolicy(root)
  if (p.autoAssign === false) return { assigned: false, skipped: 'auto_assign_disabled', verdict: null }
  const rows = readModeLedgerRows(root)
  const effective = foldModeLedger(rows)
  const prev = effective.get(card.id)
  const { verdict, fallback } = resolveAttributionVerdict(card, { originMode, aiBucket, aiSharedCategory, aiReason, policy: p })
  if (prev) return { assigned: false, skipped: 'already_assigned', verdict, existing: prev }
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  const revision = nextRevision(rows, card.id)
  const sourceSha256 = cardSha256(root, card)
  const row = {
    version: MODE_LEDGER_VERSION,
    op: 'assign',
    batchId: batchId || `auto-${at.slice(0, 10).replaceAll('-', '')}-${Math.random().toString(36).slice(2, 6)}`,
    at,
    actor,
    confirmedBy: verdict.source === 'ai' ? 'AI 自动判定（受授权策略约束）' : '本地自动规则（受授权策略约束）',
    confirmationRef: `policy-v${AUTO_POLICY_VERSION}`,
    reason: verdict.reason,
    cardId: card.id,
    cardKind: card.kind,
    title: card.title,
    bucket: verdict.bucket,
    status: 'auto',
    sourcePath: card.file,
    sourceSha256,
    revision,
    classification: {
      draftNo: null,
      draftConfidence: verdict.confidence,
      draftReason: verdict.reason,
      draftNote: fallback || (verdict.category ? `共享类别：${sharedCategoryLabel(verdict.category) || verdict.category}` : '按本地自动规则落桶'),
      source: verdict.source,
      originMode: verdict.originMode,
      category: verdict.category,
      policyVersion: AUTO_POLICY_VERSION,
    },
    ...(sourceEventId ? { sourceEventId: String(sourceEventId) } : {}),
  }
  appendJsonl(root, MODE_LEDGER_PATH, row)
  return { assigned: true, row, verdict, fallback }
}

/** 用户/AI 显式纠正归属：追加新行，revision+1，不覆盖旧行；之后自动程序不会再动这张卡。 */
export function reclassifyCardBucket(root, cardId, bucket, {
  reason = '', actor = 'user', now = new Date(), category = null, expectedSha = null,
} = {}) {
  const id = String(cardId || '').trim()
  if (!id) fail('BAD_CARD', 'cardId 必填')
  const b = normalizeModeBucket(bucket)
  const { cards, warnings } = loadCards(root)
  if (warnings.length) fail('CARDS_HAVE_WARNINGS', `读卡有警告：${warnings.join('；')}`)
  const card = cards.find((c) => c.id === id)
  if (!card) fail('CARD_NOT_FOUND', `找不到在役卡片：${id}`)
  const sha = cardSha256(root, card)
  if (expectedSha && expectedSha !== sha) fail('CARD_CHANGED', '卡片原文已变化，请刷新后再改归属')
  const rows = readModeLedgerRows(root)
  const effective = foldModeLedger(rows)
  const prev = effective.get(id)
  if (prev && prev.bucket === b && prev.sourceSha256 === sha) {
    return { changed: false, cardId: id, bucket: b, row: prev }
  }
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  const revision = nextRevision(rows, id)
  const row = {
    version: MODE_LEDGER_VERSION,
    op: 'assign',
    batchId: `correct-${at.slice(0, 10).replaceAll('-', '')}-${Math.random().toString(36).slice(2, 6)}`,
    at,
    actor: String(actor || 'user').slice(0, 80),
    confirmedBy: String(actor || 'user').slice(0, 80),
    confirmationRef: 'reclassify',
    reason: String(reason || '用户/AI 纠正归属').slice(0, 500),
    cardId: id,
    cardKind: card.kind,
    title: card.title,
    bucket: b,
    status: 'confirmed',
    correction: true,
    revision,
    ...(prev ? { supersedesRevision: Number.isInteger(prev.revision) ? prev.revision : null } : {}),
    sourcePath: card.file,
    sourceSha256: sha,
    classification: {
      draftNo: null,
      draftConfidence: null,
      draftReason: String(reason || '纠正归属').slice(0, 300),
      draftNote: category ? `共享类别：${sharedCategoryLabel(category) || category}` : '纠正后生效',
      source: 'correction',
      category: b === 'shared' ? (category || null) : null,
    },
  }
  appendJsonl(root, MODE_LEDGER_PATH, row)
  return { changed: true, cardId: id, bucket: b, row, previous: prev || null }
}

/** 给所有未归属卡自动补账（不覆盖已有归属，包括用户纠正过的卡）。 */
export function autoAssignMissing(root, { now = new Date(), batchId = null } = {}) {
  const p = readAutoPolicy(root)
  if (p.autoAssign === false) return { ok: true, assigned: 0, skipped: 'auto_assign_disabled', results: [] }
  const { cards } = loadCards(root)
  const rows = readModeLedgerRows(root)
  const effective = foldModeLedger(rows)
  const bid = batchId || autoBatchId(now)
  const results = []
  let assigned = 0
  for (const card of cards) {
    if (effective.has(card.id)) continue
    const r = autoAssignCard(root, card, { policy: p, now, batchId: bid })
    results.push({ cardId: card.id, ...r })
    if (r.assigned) assigned += 1
  }
  const report = attributionSummary(root)
  return { ok: true, batchId: bid, assigned, results, report }
}

export function attributionSummary(root) {
  const { cards } = loadCards(root)
  const rows = readModeLedgerRows(root)
  const effective = foldModeLedger(rows)
  const counts = Object.fromEntries(MODE_BUCKETS.map((b) => [b, 0]))
  let auto = 0, confirmed = 0, unclassified = 0
  for (const c of cards) {
    const r = effective.get(c.id)
    if (!r) { unclassified += 1; continue }
    counts[r.bucket] = (counts[r.bucket] || 0) + 1
    if (r.status === 'auto') auto += 1
    else confirmed += 1
  }
  return { totalCards: cards.length, assigned: auto + confirmed, auto, confirmed, unclassified, bucketCounts: counts, ledgerRows: rows.length }
}

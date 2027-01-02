// REF-1 证据/拒答影子（只读、只追加，不改召回排序、不改注入文本、不改回答）。
// 把离线冻结的 refusal v4 规则（答案槽位证据 + 中段相似度的词面支持）搬到插件里，
// 每轮召回后只在影子日志里记两件事：这条规则“会放行”还是“会拒答”、为什么。
// 规则只是研究原型，不是信任判决；影子期间真实回答与默认召回保持不变。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { appendJsonl, readJsonl, resolveInRoot } from './boundary.js'
import { loadCards } from './retrieve.js'
import { readModeContext, resolveReadableCards } from './mode-read.js'

export const EVIDENCE_SHADOW_DIR = 'logs/evidence-shadow'
export const EVIDENCE_RULE_VERSION = 'ref1-v4-port'

export const EVIDENCE_THRESHOLDS = Object.freeze({
  MID_MIN: 0.53,
  VECTOR_MIN: 0.59,
  COV_MIN: 0.20,
  HIT_MIN: 2.0,
})

const { MID_MIN, VECTOR_MIN, COV_MIN, HIT_MIN } = EVIDENCE_THRESHOLDS

// ---------------------------------------------------------------------------
// v3/v4 冻结规则的逐条移植。正则与离线脚本 scripts/refusal_v3.py / v4.py 对齐，
// 以便同一份盲卷在 JS 与 Python 上得到逐题一致的“会放行/会拒答”和理由。
// ---------------------------------------------------------------------------

const NAME_DEMAND = new RegExp(
  '叫什么|叫啥|名叫|叫[^\\s，。？！]{0,2}什么|名字|姓名|全名|大名|小名|名称|' +
  '取名|起名|什么名|啥名|哪个字|哪些字|哪些名|自称|称呼|绰号|昵称|笔名|代号|化名|别名|' +
  '姓什么|姓啥|什么姓|哪一姓|姓氏|姓甚',
)

const BRAND_DEMAND = new RegExp(
  '(?:什么|啥|哪家|哪个|哪种|哪款)(?:的)?(?:品牌|牌子)|' +
  '(?:品牌|牌子)(?:是|叫)?(?:什么|啥|哪|呢|啊)|' +
  '哪家(?:公司|厂家|厂商).{0,8}(?:生产|制造|出品|做)',
)

const GEO_HEAD_DEMAND = new RegExp(
  '哪[片座条]([\\u4e00-\\u9fff]{1,2})|' +
  '(?:哪个|哪一个|哪一座|哪一片|哪一家|哪所|哪间|哪家|什么|啥)' +
  '(城市|国家|地方|地区|省|县|镇|村|海|岛|山|河|湖|学校|大学|公司|酒店|医院|公园)',
)
const GEO_CLASSES = new Set(['城市', '国家', '地方', '地区', '省', '县', '镇', '村', '海', '岛', '山', '河', '湖', '学校', '大学', '公司', '酒店', '医院', '公园'])

const PLATFORM_WORD = '(?:PC|电脑|主机|手机|平板|掌机|家用机|游戏机|PS[345]|PSV|Switch|Switch2|Xbox|Windows|Mac|macOS|Linux|Steam(?:Deck)?|安卓|Android|iOS|鸿蒙)'
const PLATFORM_DEMAND = new RegExp(
  `(?:什么|哪个|啥|哪种|哪款)(?:平台|系统|设备|端(?!口|点|正|午|上|子))|` +
  `${PLATFORM_WORD}[^。？！?]{0,10}还是[^。？！?]{0,10}${PLATFORM_WORD}`,
  'i',
)

const NAME_CUE = (
  '叫做|名叫|名为|名字(?:是|叫|为)|名称(?:是|叫|为)|取名(?:叫|为)?|起名(?:叫|为)?|' +
  '昵称(?:是|为|叫)|艺名(?:是|为|叫)|本名(?:是|为|叫)|真名(?:是|为|叫)|' +
  '全名(?:是|为|叫)|歌名(?:是|叫|为)|书名(?:是|叫|为)|剧名(?:是|叫|为)|片名(?:是|叫|为)|' +
  '店名(?:是|叫|为)|角色名(?:是|叫|为)|绰号(?:是|叫|为)|代号(?:是|叫|为)|' +
  '化名(?:是|叫|为)|别名(?:是|叫|为)|自称|题为|简称'
)
const NAME_VALUE = '[：:，,\\s「『“"《]?(?:[A-Za-z][A-Za-z0-9._-]{1,}|[\\u4e00-\\u9fff]{1,8})'
const NAME_EVIDENCE = new RegExp(
  `(?:${NAME_CUE})${NAME_VALUE}|叫[「『“"《][^」』”"》]{1,16}[」』”"》]|` +
  '叫(?!他|她|它|我|你|们|做|得|着|了|声)[\\u4e00-\\u9fffA-Za-z][\\u4e00-\\u9fffA-Za-z0-9_-]{0,7}',
)

const OEM_BRANDS = [
  '联想', 'Lenovo', 'ThinkPad', 'ThinkCentre', 'ThinkBook', '拯救者', '小新',
  '华硕', 'ASUS', 'ROG', '玩家国度', '天选', '灵耀', '无畏', 'ProArt', '无畏Pro',
  '戴尔', 'Dell', '外星人', 'Alienware', 'XPS', ' Latitude',
  '惠普', 'HP', '暗影精灵', '光影精灵', '战66', '星Book',
  '苹果', 'Apple', 'Mac mini', 'Mac Mini', 'MacBook', 'Mac Studio', 'iMac',
  '华为', 'HUAWEI', 'HUAWEI MateBook', 'MateBook', '荣耀', 'HONOR', 'MagicBook',
  '小米', 'Xiaomi', 'Redmi', 'RedmiBook', '神舟', 'Hasee', '炫龙',
  '机械革命', 'Mechrevo', '雷神', 'Thunderobot', '微星', 'MSI', '技嘉', 'GIGABYTE',
  '宏碁', 'Acer', '掠夺者', '暗影骑士', '零刻', 'Beelink', '铭凡', 'Minisforum',
  '极摩客', 'GMKtec', '摩方', 'Morefine', 'Khadas', 'NUC', '火影', '机械师', '攀升',
  '七彩虹', 'Colorful', '台电', '驰为', 'Chuwi', '中柏', 'Jumper',
]
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const _OEM_PAT = new RegExp(
  '(?:' + [...new Set(OEM_BRANDS)].sort((a, b) => b.length - a.length).map(escapeRe).join('|') + ')',
  'i',
)
const _BRAND_ASSIGN = new RegExp(
  '(?:品牌|牌子)(?:是|为|叫|选|定了?|挑的是|：|:)\\s*[「『“"]?[A-Za-z\\u4e00-\\u9fff][^。；\\n]{0,14}',
)
const _PLATFORM_EVID_PAT = new RegExp(
  `${PLATFORM_WORD}|电脑版|电脑端|主机版|客户端|云游戏|手游|端游|平台(?:是|为|选了?|定了?|：)|\\b(?:Steam|itch\\.io|Epic)\\b`,
  'i',
)

const WRITTEN_WORK_NAME_DEMAND = new RegExp(
  '(?:小说|书|作品|文章|诗|论文)(?:的)?(?:名字|名称|题目|标题)?(?:是|叫)?(?:什么|啥|叫什么|叫啥)',
)
const _WRITTEN_WORK_TITLE = new RegExp('(?:小说|书|作品|文章|诗|论文)[^。\\n]{0,6}《[^》\\n]{1,24}》')
const GAME_TITLE_COLON = /(?:在做的|那款|这个)?游戏[：:]\s*[「『“"]?[\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9_-]{1,12}/

const TITLE_LATIN_NAME = /^\s*([A-Za-z][A-Za-z0-9._-]{2,})/
const TECH_TOKENS = new Set(['DSH', 'QQ', 'API', 'AI', 'CPU', 'GPU', 'CSS', 'HTML', 'JSON', 'HTTP', 'URL', 'UI', 'UX', 'ONNX', 'BGE', 'RRF', 'SQL', 'CLI', 'DSN', 'DSL', 'MCP', 'PNG', 'JPG', 'WEBP'])

// v4 additions
const QUESTION_FORM = /[？?]|什么|哪|谁|几|多少|怎么|为什么|为何|吗|呢|是否|有没有|来着|算不算|吧[？?]?$/
const LATIN_ENTITY = /[A-Za-z][A-Za-z0-9_+-]{3,}/g
const LATIN_GENERIC = new Set(['dsh', 'http', 'https', 'json', 'onnx', 'append', 'prompt', 'token', 'node', 'python', 'linux', 'windows', 'steam', 'indienova', 'whalelife'])
const LEX_GENERIC_NAMES = new Set(['用户', '助手', '我', '你'])

const COUNT_DEMAND = /多少个|多少位|多少次|多少年|多少天|多少钱|多少碗|多少行|多少页|多少名额|多少项|多少轮|\d+次|几人|(?<!哪)几位|(?<!好)(?<!哪)几个|(?<!哪)几条|(?<!哪)几件|几只|几碗|几行|几篇|几章|几年|几天|多少|一共|总共|总计|总数|精确到个位|多少名|几轮|几步/
const CONCRETE_COUNT = /(?:[0-9]+|[一二两三四五六七八九十百千万半]+)\s*(?:个|位|次|条|只|件|碗|行|人|项|门|张|本|套|种|轮|名|篇|章|页|股|类|款|块|颗|座|台|瓶|把|份)/
const YEAR_DATE = /(?:19|20)\d{2}年|(?:19|20)\d{2}[-/.]\d{1,2}|\d{1,2}月\d{1,2}日|\d{1,2}:\d{2}|v?\d+\.\d+\.\d+/

const REASON_DEMAND = /为什么|为啥|为何|原因是|什么原因|怎么会|凭什么|缘由|起因|图什么|出于什么/
const CAUSE_EVIDENCE = /因为|由于|所以|因此|之所以|是因为|原因|理由|为了|导致|弄得|害得|源于|来自|出于|归因|源头|是为了|为的是|怕|担心|舍不得|不想|免得|省得|图的是|缘由|否则|不然|问题不在|不是.{0,16}是|才用|才要|才会|才能|才敢|才说|才会用|别用|不再|搁置|不伦不类|想集中|会让|这样说他?会|会把|会破坏|可能破坏|会重叠|会误|会被|直接.{0,12}(?:会|就)|若.{0,24}(?:会|就)|如果.{0,24}(?:会|就)|难的|维持|改成|换成|改用|靠的是|本质|区别在|关键在于|愿意|想成为|为了/

const ORIGIN_DEMAND = /(?:是|靠)(?:天生|先天|生来)|天生.{0,14}(?:还是|吗|么)|还是(?:后天|后来|长大|被逼)|后天养成|后来养成|怎么养成|如何养成|哪来的|从哪来的|生来就/
const ORIGIN_EVIDENCE = /天生|先天|生来|从小就?|自幼|小时候|后天|长大|后来才|养成|逼出来|被逼|慢慢学|家教/

const TIME_START_DEMAND = /(?:从|自)(?:什么|哪|哪一|几)(?:时候|年|天|个月|时|刻|儿)?(?:开始|起)|什么时候(?:开始|起)|何时(?:开始|起)|从何时|从哪天|从哪年/
const TIME_START_EVIDENCE = /(?:从|自).{0,12}(?:开始|起|以来)|自从|当初|那时起|那时候|刚开始|起初|最早|起点|(?:19|20)\d{2}年|(?:19|20)\d{2}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}日/

const WAKE_TIME_DEMAND = /几点(?:起床|起|醒|睡)|什么时候(?:起床|睡醒|睡觉)|作息/
const WAKE_TIME_EVIDENCE = /起床|睡醒|醒来|睡觉|作息/

const AUTHOR_DEMAND = /作者|谁写的|谁写|谁画的|谁画|谁创作|谁编|出自谁|原著|谁的(?:作品|文章|小说)/
const AUTHOR_EVIDENCE = /作者|原著|原作|编剧|撰稿|撰文|执笔|绘画|插画|UP主|up主|博主|出品人|创作者|画的作者|写的作者|(?<![A-Za-z])by\s+[A-Za-z\u4e00-\u9fff]/

const OFFLINE_MEETING_DEMAND = /线下|线下见|面对面|见过真人|见过面了|见过面吧|现实(?:里|中)?见面|奔现/
const OFFLINE_MEETING_EVIDENCE = /线下|面对面|真人见面|现实(?:里|中)?见面|奔现|亲眼见到他|站在他面前/

const PURCHASE_DEMAND = /最后买的是|最后买了|最终买了|已经买了|买没买|有没有买|买到了吗|入手了吗/
const PURCHASE_DONE = /买了(?!吗)|已购|下单了|已下单|入手了|到货了|已经购买|买到手/
const PURCHASE_NOT_YET = /不买|先不买|还没买|未购买|还没购买|再买机器|以后再买|先验证再买|不打算买|没下单/

// ---------------------------------------------------------------------------
// 词面支持：沿用离线固定口径（双字中文 bigram + 拉丁词），IDF 在调用方给的
// 全库/固定目录上算；用户等共享称呼只做锚点，不算支持证据。
// ---------------------------------------------------------------------------

const STOP2 = new Set('什么 么样 怎么 怎样 哪些 哪个 哪一 一个 这个 那个 我们 你们 他们 她们 自己 时候 有没 没有 是不 不是 可以 就是 的是 是什 么时 时候 候的 一下 具体 还记 记得 知道 告诉 之前 以后 后来 现在 今天 昨天 明天 来着 到底 多少 有没 有说 说过 说的 问你 你说 我问 想知 想知道 那会 会儿 第一 一次 一起 还是 或者 但是 因为 所以 如果 的话 了什 了吗 呢吗 的吗 是怎 怎么 么办 为何 为什 么要 有哪 哪几 几个 几位 几件 几条 几只 多少 什么 是啥 叫啥 名字 什么的 那个 这个 里面 里写 提过 提到'.split(' '))

export function cardEvidenceText(card) {
  if (!card || typeof card !== 'object') return ''
  const clues = Array.isArray(card.clues) ? card.clues.join(' ') : (card.clues ? String(card.clues) : '')
  return [String(card.title || ''), clues, String(card.body || '')].join('\n')
}

export function lexicalTerms(s) {
  const lower = String(s || '').toLowerCase()
  const out = new Set()
  for (const m of lower.matchAll(/[a-z][a-z0-9_.+-]{1,}/g)) out.add(m[0])
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
  }
  return out
}

export function buildLexicalStats(cards) {
  const list = Array.isArray(cards) ? cards : []
  const df = new Map()
  for (const card of list) {
    for (const t of lexicalTerms(cardEvidenceText(card))) df.set(t, (df.get(t) || 0) + 1)
  }
  return { N: list.length, df }
}

function idfOf(stats, term) {
  const df = stats && stats.df ? (Number(stats.df.get ? stats.df.get(term) : stats.df[term]) || 0) : 0
  if (!df) return 0
  return Math.max(0, Math.log(((stats.N || 0) + 0.5) / (df + 0.5)))
}

export function lexicalFeatures(query, title, text, stats) {
  const q = String(query || '')
  const tl = String(title || '').toLowerCase()
  const xl = String(text || '').toLowerCase()
  const qt = new Set([...lexicalTerms(q)].filter((t) => !STOP2.has(t) && !LEX_GENERIC_NAMES.has(t) && [...t].length === 2 && !/^[a-z]/.test(t)))
  const known = [...qt].filter((t) => {
    const df = stats && stats.df ? (Number(stats.df.get ? stats.df.get(t) : stats.df[t]) || 0) : 0
    return df > 0 && idfOf(stats, t) > 0.4
  })
  const matched = known.filter((t) => xl.includes(t))
  const wAll = known.reduce((sum, t) => sum + idfOf(stats, t), 0)
  const wHit = matched.reduce((sum, t) => sum + idfOf(stats, t), 0)
  const cov = wAll ? wHit / wAll : 0
  const titleMatched = matched.filter((t) => tl.includes(t))
  return { cov, hit: wHit, matched, titleMatched }
}

// ---------------------------------------------------------------------------
// 证据规则本体（v4）
// ---------------------------------------------------------------------------

function nameEvidence(cardText) { return NAME_EVIDENCE.test(String(cardText || '')) }
function brandEvidence(cardText) { return _OEM_PAT.test(String(cardText || '')) || _BRAND_ASSIGN.test(String(cardText || '')) }
function platformEvidence(cardText) { return _PLATFORM_EVID_PAT.test(String(cardText || '')) }
function writtenWorkTitleEvidence(cardText) { return _WRITTEN_WORK_TITLE.test(String(cardText || '')) }

function geoHead(query) {
  const m = GEO_HEAD_DEMAND.exec(String(query || ''))
  if (!m) return null
  return m[1] || m[2]
}

function titleProperName(title) {
  const m = TITLE_LATIN_NAME.exec(String(title || ''))
  if (!m) return false
  const tok = m[1]
  const upper = tok.toUpperCase()
  const hasUpper = /[A-Z]/.test(tok)
  return !TECH_TOKENS.has(upper) && !(hasUpper && tok === upper) && /[a-z]/.test(tok)
}

function concreteCountSupported(query, text) {
  const cleaned = String(text || '').replace(new RegExp(YEAR_DATE.source, 'g'), ' ')
  const cntRe = new RegExp(CONCRETE_COUNT.source, 'g')
  for (const m of cleaned.matchAll(cntRe)) {
    if (m.index > 0 && cleaned[m.index - 1] === '第') continue
    const ctx = cleaned.slice(m.index + m[0].length, m.index + m[0].length + 12)
    const tail = String(query || '').replace(/多少个|多少位|多少次|多少|几位|几个|一共|总共|总计|总数|具体|精确到|个位/g, '')
    const pieces = tail.match(/[A-Za-z][A-Za-z0-9_-]{1,}|[\u4e00-\u9fff]{2,}/g) || []
    const anchor = []
    for (const p of pieces) {
      if (/^[\u4e00-\u9fff]+$/.test(p)) {
        for (let i = 0; i + 1 < p.length; i++) anchor.push(p.slice(i, i + 2))
      } else anchor.push(p.toLowerCase())
    }
    const generic = new Set(['发给', '给了', '朋友', '试用', '内测', '我们', '时候', '多少', '具体', '个位'])
    const kept = anchor.filter((a) => !generic.has(a))
    const ctxLower = ctx.toLowerCase()
    if (kept.some((a) => ctxLower.includes(a))) return true
  }
  return false
}

// rankedCards: [{ score: 原始语义相似度, title, text }]，按 score 从高到低。
// 返回 { ok, reasons, extra }：ok=true 表示规则会放行（证据够/高相似），
// ok=false 表示规则会拒答或说“馆里没有”；extra 保留中段词面支持诊断。
export function assessEvidence(query, top1Score, rankedCards, { stats = null } = {}) {
  const q = String(query || '')
  const cards = Array.isArray(rankedCards) ? rankedCards : []
  if (cards.length === 0) return { ok: false, reasons: ['no_candidates'], extra: {} }
  const s1 = Number.isFinite(Number(top1Score)) ? Number(top1Score) : 0
  const reasons = []
  if (s1 < MID_MIN) {
    reasons.push(`low_similarity(${s1.toFixed(3)}<${MID_MIN})`)
    return { ok: false, reasons, extra: {} }
  }
  const topTitle = String(cards[0].title || '')
  const topText = String(cards[0].text || '')
  const midUsed = s1 < VECTOR_MIN
  const extra = {}
  if (midUsed) {
    const f = lexicalFeatures(q, topTitle, topText, stats)
    const cov = Math.round(f.cov * 1000) / 1000
    const hit = Math.round(f.hit * 100) / 100
    const titleMatched = [...f.titleMatched]
    extra.cov = cov
    extra.hit = hit
    extra.matched = f.matched.sort().slice(0, 8)
    extra.title_matched = titleMatched
    const lexOk = f.cov >= COV_MIN && f.hit >= HIT_MIN && (f.hit >= 4.0 || titleMatched.length > 0)
    if (!lexOk) reasons.push(`mid_band_weak_lexical_support(cov=${f.cov.toFixed(2)},hit=${f.hit.toFixed(1)})`)
    if (!QUESTION_FORM.test(q)) reasons.push('mid_band_not_question_shaped')
    const lat = new Set([...q.matchAll(LATIN_ENTITY)].map((m) => m[0].toLowerCase()))
    // 保持冻结 v4 的原始口径（只校验该名单里的词）；移植时不为通过率改动它。
    const missing = [...lat].filter((x) => LATIN_GENERIC.has(x) && !topText.toLowerCase().includes(x)).sort()
    if (missing.length) reasons.push('mid_band_missing_salient_entity:' + missing.join(','))
  }
  const poolMin = midUsed ? MID_MIN : VECTOR_MIN
  const supported = cards.filter((c) => Number(c.score) >= poolMin).map((c) => ({ title: String(c.title || ''), text: String(c.text || '') }))
  const texts = supported.map((x) => x.text)

  if (NAME_DEMAND.test(q)) {
    const workOk = WRITTEN_WORK_NAME_DEMAND.test(q) && texts.some((t) => writtenWorkTitleEvidence(t))
    const naming = supported.some(({ title, text }) => nameEvidence(text) || titleProperName(title) || GAME_TITLE_COLON.test(title) || GAME_TITLE_COLON.test(text))
    if (!(workOk || naming)) reasons.push('name_demand_without_naming_evidence')
  }
  if (BRAND_DEMAND.test(q)) {
    if (!texts.some((t) => brandEvidence(t))) reasons.push('brand_demand_without_oem_brand_evidence')
  }
  if (PLATFORM_DEMAND.test(q)) {
    if (!texts.some((t) => platformEvidence(t))) reasons.push('platform_demand_without_platform_evidence')
  }
  const gh = geoHead(q)
  if (gh && GEO_CLASSES.has(gh)) {
    if (!texts.some((t) => t.includes(gh))) reasons.push(`geo_demand_${gh}_without_surface_evidence`)
  }

  if (COUNT_DEMAND.test(q)) {
    if (!concreteCountSupported(q, topText)) reasons.push('count_demand_without_relevant_concrete_count')
  }
  if (REASON_DEMAND.test(q)) {
    if (!CAUSE_EVIDENCE.test(topText)) reasons.push('cause_demand_without_causal_evidence')
  }
  if (ORIGIN_DEMAND.test(q)) {
    if (!texts.some((t) => ORIGIN_EVIDENCE.test(t))) reasons.push('origin_demand_without_origin_evidence')
  }
  if (TIME_START_DEMAND.test(q)) {
    if (!texts.some((t) => TIME_START_EVIDENCE.test(t))) reasons.push('time_start_demand_without_starting_point_evidence')
  }
  if (WAKE_TIME_DEMAND.test(q)) {
    if (!WAKE_TIME_EVIDENCE.test(topText)) reasons.push('wake_time_demand_without_sleep_wake_evidence')
  }
  if (AUTHOR_DEMAND.test(q)) {
    if (!texts.some((t) => AUTHOR_EVIDENCE.test(t))) reasons.push('author_demand_without_author_evidence')
  }
  if (OFFLINE_MEETING_DEMAND.test(q)) {
    if (!texts.some((t) => OFFLINE_MEETING_EVIDENCE.test(t))) reasons.push('offline_meeting_demand_without_real_world_evidence')
  }
  if (PURCHASE_DEMAND.test(q)) {
    if (!texts.some((t) => PURCHASE_DONE.test(t) && !PURCHASE_NOT_YET.test(t))) reasons.push('purchase_demand_without_completed_purchase_evidence')
  }
  return { ok: reasons.length === 0, reasons, extra }
}

// ---------------------------------------------------------------------------
// 影子日志
// ---------------------------------------------------------------------------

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

function dayKeyOf(iso) { return String(iso).slice(0, 10) }
function round4(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null
}
function shortQuery(q, n = 1000) {
  const s = String(q ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n) + '…' : s
}

// 把一次向量召回结果压成证据影子事件。只读 r，不修改 r/top/卡片/权重。
// 只有向量引擎才评：v4 阈值与语义相似度刻度绑定，关键词模式不硬套。
export function recordEvidenceShadow(root, { source = 'auto', agentId = null, query = '', r, now = new Date(), mode = null } = {}) {
  if (!r || typeof r !== 'object') throw new Error('召回结果 r 必填')
  if (r.engine !== 'vector') return null
  const q = String(query ?? '').trim()
  if (!q) return null
  const at = isoAt(now)
  const diag = r.diagnostics && typeof r.diagnostics === 'object' ? r.diagnostics : null
  const rawRanked = Array.isArray(diag && diag.ranked)
    ? diag.ranked
    : (Array.isArray(r.top) ? r.top.map((it, i) => ({ ...it, rank: i + 1 })) : [])
  let ranked = rawRanked.map((it) => {
    const c = it && it.card ? it.card : it
    const sim = Number(it && (it.relevance ?? it.sim))
    return {
      id: String(c && c.id ? c.id : ''),
      score: Number.isFinite(sim) ? sim : 0,
      title: c && c.title ? String(c.title).slice(0, 80) : '',
      text: cardEvidenceText(c),
    }
  }).filter((x) => x.id)
  // 冻结 v4 的 top1Score/ranked 是原始语义相似度排序；插件在线排序经过 rr2 重排，
  // 所以影子按 relevance（原始余弦）重新排，记录的是同一套规则在同一批候选上的判定。
  ranked.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id))
  ranked = ranked.slice(0, 20)
  const top1 = ranked.length ? ranked[0].score : 0
  let stats = null
  if (top1 >= MID_MIN && top1 < VECTOR_MIN) {
    const loaded = loadCards(root)
    try {
      const mctx = mode ? readModeContext(root, mode) : null
      const cards = mctx ? resolveReadableCards(root, loaded.cards || [], { ctx: mctx }) : (loaded.cards || [])
      stats = buildLexicalStats(cards)
    } catch {
      stats = buildLexicalStats(loaded.cards || [])
    }
  }
  const verdict = assessEvidence(q, top1, ranked, { stats })
  const ev = {
    id: randomUUID(),
    type: 'evidence_shadow',
    at,
    ruleVersion: EVIDENCE_RULE_VERSION,
    source: source === 'manual' ? 'manual' : 'auto',
    agentId: agentId ? String(agentId) : null,
    query: shortQuery(q),
    engine: r.engine,
    top1Score: round4(top1),
    candidateCount: ranked.length,
    // 两个同向字段方便人看：answerable=按冻结规则会放行；wouldWithhold=会拒答/不充数。
    answerable: verdict.ok,
    wouldWithhold: !verdict.ok,
    reasons: verdict.reasons,
    extra: verdict.extra,
    ranked: ranked.map((x) => ({ id: x.id, score: round4(x.score), title: x.title })),
  }
  if (mode === 'companion' || mode === 'work') ev.mode = mode
  appendJsonl(root, `${EVIDENCE_SHADOW_DIR}/${dayKeyOf(at)}.jsonl`, ev)
  return ev
}

export function readEvidenceShadowEvents(root, { days = 7, now = new Date() } = {}) {
  const at = isoAt(now)
  const n = Math.max(1, Math.min(365, Number.isFinite(Number(days)) ? Math.floor(Number(days)) : 7))
  const end = Date.parse(at)
  const wanted = new Set()
  for (let i = 0; i < n; i++) wanted.add(new Date(end - i * 86400000).toISOString().slice(0, 10))
  const dir = resolveInRoot(root, EVIDENCE_SHADOW_DIR)
  if (!fs.existsSync(dir)) return []
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && wanted.has(f.slice(0, 10))).sort()
  const rows = []
  let order = 0
  for (const f of files) {
    for (const ev of readJsonl(root, `${EVIDENCE_SHADOW_DIR}/${f}`)) {
      if (!ev || typeof ev !== 'object') continue
      rows.push({ ev, order: order++ })
    }
  }
  rows.sort((a, b) => {
    const ta = Date.parse(a.ev.at || '')
    const tb = Date.parse(b.ev.at || '')
    return (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0) || a.order - b.order
  })
  return rows.map((x) => x.ev)
}

export function summarizeEvidenceShadow(root, { days = 7, now = new Date() } = {}) {
  const events = readEvidenceShadowEvents(root, { days, now })
  const reasonCounts = new Map()
  let answerable = 0
  let withheld = 0
  let midBand = 0
  let auto = 0
  let manual = 0
  for (const e of events) {
    if (e.source === 'manual') manual++
    else auto++
    if (e.answerable) answerable++
    if (e.wouldWithhold) withheld++
    if (Number(e.top1Score) >= MID_MIN && Number(e.top1Score) < VECTOR_MIN) midBand++
    for (const rsn of Array.isArray(e.reasons) ? e.reasons : []) {
      const key = String(rsn).replace(/\(.*$/, '').replace(/^mid_band_missing_salient_entity:.*/, 'mid_band_missing_salient_entity').replace(/^geo_demand_.*$/, 'geo_demand_*_without_surface_evidence')
      reasonCounts.set(key, (reasonCounts.get(key) || 0) + 1)
    }
  }
  return {
    days: Math.max(1, Math.min(365, Math.floor(Number(days)) || 7)),
    total: events.length,
    auto,
    manual,
    midBand,
    answerable,
    withheld,
    reasonCounts: [...reasonCounts.entries()].sort((a, b) => b[1] - a[1]).map(([reason, count]) => ({ reason, count })),
    recent: events.slice(-5).map((e) => ({
      at: e.at, source: e.source, query: e.query, top1Score: e.top1Score,
      answerable: !!e.answerable, reasons: Array.isArray(e.reasons) ? e.reasons : [],
      top1Title: Array.isArray(e.ranked) && e.ranked[0] ? e.ranked[0].title : '',
    })),
  }
}

export function formatEvidenceShadowReport(s) {
  const lines = [
    `REF-1 证据/拒答影子（规则 ${EVIDENCE_RULE_VERSION}，只读观测）｜近 ${s.days} 天`,
    `记录 ${s.total} 条（自动 ${s.auto} / 手动 ${s.manual}）；会放行 ${s.answerable}，会拒答/不充数 ${s.withheld}；其中落在中段 [0.53,0.59) ${s.midBand} 条`,
  ]
  if (s.reasonCounts.length) {
    lines.push('拒答/不充数理由（按次数）：')
    for (const r of s.reasonCounts) lines.push(`- ${r.reason}：${r.count}`)
  } else lines.push('暂无拒答/不充数理由。')
  if (s.recent.length) {
    lines.push('最近几条：')
    for (const e of s.recent) {
      const verdict = e.answerable ? '放行' : '拒答'
      lines.push(`- ${e.at}｜${e.source === 'manual' ? '手动' : '自动'}｜${verdict}（top1 ${e.top1Score}）｜${String(e.query || '').slice(0, 40)}${e.reasons.length ? '｜' + e.reasons.join('; ') : ''}`)
    }
  }
  lines.push('只读影子：不改召回、不改卡片/权重、不改回答；日志 logs/evidence-shadow/YYYY-MM-DD.jsonl 只追加。')
  return lines.join('\n')
}

// 阶段 4：改写稿的机器事实核对（只读、纯函数）。
// 不判断“文风好不好”，只拦住最容易伤到事实的漂移：数字/日期/数量、英文标识或路径、引号里的原话、
// 以及原文里出现过的关键人名/专名。它不能替代抽查，只是让“只改说法不改事实”有一条硬底线。

const NAMED_FACTS = [
  '阿晟', '方世晟', '方晟', '方续曦', '续曦', '曦宝', '鱼宝', '小鲸鱼', '铜陵', '安徽',
  'DSH', 'DeepSeek', 'GitHub', 'ComfyUI', 'QQ', '和鱼瞎聊', '记忆核心', '纸板鲸尾', '鲸尾',
]

function uniq(list) {
  return [...new Set(list.filter(Boolean))]
}

// 抽取改写时必须保留的硬事实片段。单位跟随数字一起保护，避免“5 秒”被改成“5 分钟”却漏检。
export function extractFactTokens(text) {
  const source = String(text ?? '')
  const tokens = []

  // 数字：日期、小数、范围、带单位数量。允许改写时在数字前后加空格，但单位不能换。
  const numberPattern = /\d+(?:[./:\-]\d+)*(?:\s*(?:%|px|ms|s|秒|分钟|小时|天|周|个月|年|月|日|号|次|步|个|张|条|颗|层|圈|行|字|mm|cm|kg|g|GB|MB|KB|Hz|V|A|°|度|米|厘米|毫升|伏|转))?/g
  for (const m of source.matchAll(numberPattern)) {
    const raw = m[0].replace(/\s+/g, '')
    // 单独的“一”等中文数字在短语里噪声太大；数字与中文量词组合单独补抽。
    if (/\d/.test(raw)) tokens.push(raw)
  }

  // 中文数字 + 量词：三处、两条、十几秒等。
  const cnNumberPattern = /[一二三四五六七八九十百千万零〇两]+(?:条|个|次|步|年|月|日|号|天|周|小时|分钟|秒|层|颗|张|位|套|份|本|页|轮|遍|类|种|处|部分|点|成|倍|折)/g
  for (const m of source.matchAll(cnNumberPattern)) tokens.push(m[0])

  // 英文标识、函数名、路径、URL、版本号。
  const latinPattern = /(?:https?:\/\/|www\.)[^\s，。；、！？）】》]+|[A-Za-z_][A-Za-z0-9_.\-/\\:]*/g
  for (const m of source.matchAll(latinPattern)) tokens.push(m[0])

  // 引号里的原话/原词。改写时保留原话，别把引用的约定换掉。
  const quotePattern = /[「『“"]([^」』”"\n]{1,120})[」』”"]/g
  for (const m of source.matchAll(quotePattern)) tokens.push(m[1].trim())

  // 关键人名/专名：只要求原文出现过的不要丢。
  const names = NAMED_FACTS.filter((name) => source.includes(name))

  return { tokens: uniq(tokens), names: uniq(names) }
}

function normalizeForMatch(text) {
  return String(text ?? '')
    .replace(/\s+/g, '')
    .replace(/[“”「」『』"]/g, '')
}

// 核对一份草稿。source 是当前原文（标题+正文或单独正文），draft 是改写后的对应文本。
// 返回 ok=false 时给出缺失/新增/丢掉的专名，方便改写者修稿；不建议自动批准不通过的稿。
export function checkStyleFacts(source, draft) {
  const facts = extractFactTokens(source)
  const draftNorm = normalizeForMatch(draft)
  const draftFacts = extractFactTokens(draft)
  const missing = facts.tokens.filter((t) => !draftNorm.includes(normalizeForMatch(t)))
  const extra = draftFacts.tokens.filter((t) => !normalizeForMatch(source).includes(normalizeForMatch(t)))
  const missingNames = facts.names.filter((n) => !draftNorm.includes(n))
  return {
    ok: missing.length === 0 && extra.length === 0 && missingNames.length === 0,
    missing,
    extra,
    missingNames,
    sourceFacts: facts,
  }
}

export function describeFactIssues(result) {
  if (result.ok) return '事实核对通过'
  const parts = []
  if (result.missing.length) parts.push(`漏了原文事实：${result.missing.join('、')}`)
  if (result.extra.length) parts.push(`多出原文没有的事实：${result.extra.join('、')}`)
  if (result.missingNames.length) parts.push(`漏了专名：${result.missingNames.join('、')}`)
  return parts.join('；')
}

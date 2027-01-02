// 配置与面板（Step 7.2）：
// 插件初始配置（cordis.patch.yml）作为基准；面板可调的阈值与开关覆盖写入 <root>/config.json（派生/可原子重算）。
// 根路径 root 只读显示，不允许从面板改（改根只能改插件配置/补丁文件），避免误指其他目录。

import {
  PATHS, SCHEMA_VERSION, DEFAULT_CONFIG, normalizeConfig,
} from './contract.js'
import { readJson, writeJsonAtomic } from './boundary.js'

export const CONFIG_META = Object.freeze([
  { key: 'recallTopK', kind: 'int', min: 1, max: 20, label: '每次最多召回卡数', desc: '综合分排序后取 top-k 张卡片全文（上限 20）' },
  { key: 'recallClueLimit', kind: 'int', min: 1, max: 30, label: '自动召回线索上限', desc: '自动召回每轮最多使用几条线索词（停用词、单字已过滤，默认 8）' },
  { key: 'recallMinRelevance', kind: 'number', min: 0, max: 100, label: '召回相关度下限', desc: '相关度低于此值视为没命中（默认 0.3；同时受最高分 35% 门槛约束）' },
  { key: 'recallExemptQuota', kind: 'int', min: 0, max: 20, label: '自动召回豁免卡配额', desc: '自动召回最多给 w5/豁免卡几张名额（默认 2，避免豁免卡霸屏）' },
  { key: 'recallTopicQuota', kind: 'int', min: 0, max: 20, label: '自动召回同主题配额', desc: '同一主题/section 最多几张（默认 2，保证来源多样）' },
  { key: 'recallCooldownMinutes', kind: 'int', min: 0, max: 1440, label: '自动召回冷却（分钟）', desc: '刚展示过的卡在多少分钟内不再自动推（默认 30；0 = 不冷却）' },
  { key: 'useBonus', kind: 'number', min: 0, max: 5, label: '真用上一次加成', desc: '第二权重每次 +useBonus（封顶 useCap）' },
  { key: 'useCap', kind: 'number', min: 0, max: 10, label: '第二权重封顶', desc: '用到次数带来的加成上限' },
  { key: 'decayDays', kind: 'int', min: 1, max: 365, label: '衰减周期（天）', desc: '每多少天没被用到开始衰减' },
  { key: 'decayStep', kind: 'number', min: 0, max: 1, label: '每周期衰减', desc: '每个衰减周期扣多少' },
  { key: 'decayCap', kind: 'number', min: 0, max: 5, label: '衰减封顶', desc: '最多扣多少（豁免卡不参与衰减）' },
  { key: 'demoteDays', kind: 'int', min: 1, max: 365, label: '候选降权天数', desc: '候选超过多少天没被选中 → 降权沉底' },
  { key: 'journalRetainDays', kind: 'int', min: 1, max: 365, label: '小账本保留天数', desc: '小账本只保留最近 N 天（含今天，默认 7）；更早的日期先自动完成初筛登记，再清理原文。候选与已转正的长期卡不受影响。' },
  { key: 'autoIndex', kind: 'bool', default: true, label: '启动自动建索引', desc: '插件加载/重载时自动重建簇摘要与权重账本（默认开）' },
  { key: 'autoBackupOnStart', kind: 'bool', default: false, label: '启动自动备份', desc: '插件加载/重载时若当天还没有备份，则自动备份一次（默认关）' },
  { key: 'recallHook', kind: 'bool', default: true, label: '前置召回钩子', desc: '把「先召回再用到记账」写进系统提示节（默认开；改后重载/重启生效）' },
  { key: 'autoOrganize', kind: 'bool', default: true, label: '自动整理（强制自动化）', desc: '定时/启动自动做初筛登记、超期降权、每日权重刷新，并在对话间隔够久、有候选时自动提醒复核（默认开）' },
  { key: 'autoRecall', kind: 'bool', default: true, label: '自动预召回（强制自动化）', desc: '每轮正式回复前自动检索相关长期记忆并注入上下文（只记 shown，用上仍靠 memory_mark_used，默认开）' },
  { key: 'eveningHour', kind: 'int', min: 0, max: 23, label: '晚间初筛小时', desc: '到这一小时后的 30 分（如 22 → 22:30）自动对当天做初筛登记（默认 22；改后重载/重启生效）' },
  { key: 'reviewGapHours', kind: 'number', min: 0, max: 87600, label: '间隔复核阈值（小时）', desc: '距上一条真人消息超过这么多小时、且有待复核候选时，自动唤起一次复核；沉默更久也照常触发、不设上限（默认 6；0 = 关闭；改后立即生效）' },
  { key: 'recallEngine', kind: 'enum', options: ['keyword', 'vector'], default: 'keyword', label: '召回引擎', desc: 'keyword = 原关键词路；vector = 本地向量语义召回（需本机模型与 Python 依赖，失败自动退回关键词；改后立即对后续召回生效）' },
])

const META_BY_KEY = new Map(CONFIG_META.map((m) => [m.key, m]))
const SWITCH_DEFAULTS = Object.freeze({ autoIndex: true, autoBackupOnStart: false, recallHook: true, autoOrganize: true, autoRecall: true })

function clone(v) { return JSON.parse(JSON.stringify(v)) }

export function metaFor(key) {
  return META_BY_KEY.get(key) || null
}

export function coerceConfigValue(key, raw) {
  const meta = META_BY_KEY.get(key)
  if (!meta) {
    const editable = CONFIG_META.map((m) => m.key).join(' / ')
    throw new Error(`不可调项：${key}（可调：${editable}；root 路径只读）`)
  }
  let v
  if (meta.kind === 'bool') {
    if (typeof raw === 'boolean') v = raw
    else {
      const s = String(raw ?? '').trim().toLowerCase()
      if (['true', '1', 'on', 'yes', '开', '是'].includes(s)) v = true
      else if (['false', '0', 'off', 'no', '关', '否'].includes(s)) v = false
      else throw new Error(`${key} 是开关，只能是 true / false`)
    }
    return v
  }
  if (meta.kind === 'enum') {
    const s = String(raw ?? '').trim().toLowerCase()
    if (!meta.options.includes(s)) throw new Error(`${key} 只能是 ${meta.options.join(' / ')}`)
    return s
  }
  if (typeof raw === 'string' && !raw.trim()) throw new Error(`${key} 不能为空`)
  const n = Number(raw)
  if (!Number.isFinite(n)) throw new Error(`${key} 必须是数字`)
  if (meta.kind === 'int' && !Number.isInteger(n)) throw new Error(`${key} 必须是整数`)
  if (n < meta.min || n > meta.max) throw new Error(`${key} 超出范围：${meta.min} ~ ${meta.max}`)
  return n
}

export function validateOverrides(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('config.json 的 overrides 必须是对象')
  const out = {}
  for (const [k, v] of Object.entries(input)) {
    out[k] = coerceConfigValue(k, v)
  }
  return out
}

export function loadConfigOverrides(root) {
  const doc = readJson(root, PATHS.config, null)
  if (doc === null) return {}
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('config.json 格式不对（应为对象）')
  if (doc.version !== SCHEMA_VERSION) throw new Error(`config.json version 必须是 ${SCHEMA_VERSION}`)
  return validateOverrides(doc.overrides || {})
}

export function effectiveConfig(baseConfig = {}, root) {
  const base = normalizeConfig(baseConfig)
  const overrides = loadConfigOverrides(root)
  const merged = { ...base, ...SWITCH_DEFAULTS, ...overrides }
  // 数值阈值再夹一遍并保持类型
  for (const m of CONFIG_META) {
    if (m.kind === 'number' || m.kind === 'int') merged[m.key] = coerceConfigValue(m.key, merged[m.key])
  }
  merged.autoIndex = !!merged.autoIndex
  merged.autoBackupOnStart = !!merged.autoBackupOnStart
  merged.recallHook = !!merged.recallHook
  merged.autoOrganize = !!merged.autoOrganize
  merged.autoRecall = !!merged.autoRecall
  return merged
}

export function configReport(baseConfig = {}, root) {
  const base = normalizeConfig(baseConfig)
  const overrides = loadConfigOverrides(root)
  const effective = effectiveConfig(base, root)
  const rows = CONFIG_META.map((m) => {
    const baseVal = (m.kind === 'bool' ? SWITCH_DEFAULTS[m.key] : base[m.key])
    const cur = effective[m.key]
    return {
      key: m.key,
      label: m.label,
      kind: m.kind,
      min: m.min ?? null,
      max: m.max ?? null,
      options: m.options ?? null,
      base: baseVal,
      override: Object.prototype.hasOwnProperty.call(overrides, m.key) ? overrides[m.key] : null,
      value: cur,
      changed: cur !== baseVal,
      desc: m.desc,
    }
  })
  return { root, baseRoot: base.root, overrides, effective: clone(effective), rows, configPath: `${root}\\config.json` }
}

function writeOverrides(root, overrides, now = new Date()) {
  const doc = {
    version: SCHEMA_VERSION,
    updatedAt: now.toISOString(),
    overrides,
  }
  writeJsonAtomic(root, PATHS.config, doc)
  return doc
}

export function setConfigOverride(root, baseConfig, key, rawValue, { now = new Date() } = {}) {
  const value = coerceConfigValue(key, rawValue)
  const existing = loadConfigOverrides(root)
  const overrides = { ...existing, [key]: value }
  writeOverrides(root, overrides, now)
  return configReport(baseConfig, root)
}

// 恢复单项：真正删掉这一条覆盖，而不是写入一个与初始值相同的覆盖。
export function unsetConfigOverride(root, baseConfig, key, { now = new Date() } = {}) {
  if (!Object.prototype.hasOwnProperty.call(META_BY_KEY.get(key) || {}, 'key')) {
    throw new Error(`不可调项：${key}`)
  }
  const existing = loadConfigOverrides(root)
  if (!Object.prototype.hasOwnProperty.call(existing, key)) return configReport(baseConfig, root)
  const overrides = { ...existing }
  delete overrides[key]
  writeOverrides(root, overrides, now)
  return configReport(baseConfig, root)
}

export function resetConfigOverrides(root, baseConfig) {
  writeOverrides(root, {}, new Date())
  return configReport(baseConfig, root)
}

export function formatConfigReport(report) {
  const lines = [
    `配置面板：${report.configPath}`,
    `数据根（只读，改根请改插件配置）：${report.baseRoot}`,
    `覆盖项：${Object.keys(report.overrides).length ? Object.entries(report.overrides).map(([k, v]) => `${k}=${v}`).join('，') : '无（全部用插件初始配置）'}`,
    '',
  ]
  for (const r of report.rows) {
    const range = r.kind === 'bool' ? '开关 true/false' : r.kind === 'enum' ? `可选 ${(r.options || []).join(' / ')}` : `${r.min} ~ ${r.max}`
    const mark = r.changed ? ' ← 面板已改' : ''
    lines.push(`- ${r.key} = ${r.value}${mark}｜${r.label}（${range}；初始 ${r.base}）｜${r.desc}`)
  }
  lines.push('', '说明：数值/开关改后立即对后续工具调用生效；“前置召回钩子”开关在插件重载/重启时生效；root 路径只读不可从面板改。')
  return lines.join('\n')
}

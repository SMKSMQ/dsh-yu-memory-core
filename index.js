// 记忆核心（dsh-yu-memory-core）
// Step 1 地基 + Step 2 采集层 + Step 3 巩固层 + Step 4 检索层（线索/匹配/综合分/前置召回/用到记账）+ Step 5 挂念账（目的层）+ Step 6 存储层（卡片库/权重账本/衰减/豁免/索引备份）+ Step 7 自动化与包装（工具与钩子/配置面板/完成度自测；7.5 打包发布暂缓）+ Step 8 强制自动化（定时整理/间隔复核提醒/每轮自动预召回/动态待办提醒）+ Step 9 召回质量（停用词/单字过滤、子串合并、IDF/相关度排序、阈值/配额/冷却、指代词上文扩展、只列标题不灌正文）。

import { ensureRoot, manifest, assertAllowedRoot, FORBIDDEN_ROOTS } from './lib/boundary.js'
import { normalizeConfig, SCHEMA_VERSION, PATHS, TONES } from './lib/contract.js'
import {
  addCandidate, listCandidates, addJournalEntry, addCollect, listCollects, storeSummary,
} from './lib/capture.js'
import {
  initialReview, lastInitialReview, promoteCandidate, demoteStale, listConsolidationLog,
} from './lib/consolidate.js'
import { recall, markUsed } from './lib/retrieve.js'
import { addPending, listPending, closePending } from './lib/pending.js'
import {
  cardLibrarySummary, buildWeightLedger, listExemptions, rebuildIndex, backupStore,
} from './lib/maintain.js'
import {
  configReport, effectiveConfig, setConfigOverride, resetConfigOverrides, formatConfigReport,
} from './lib/configpanel.js'
import { runStartupHooks, formatStartupInfo } from './lib/automation.js'
import {
  installAutoHooks, formatAutomationReport, runAutoMaintenance,
} from './lib/routine.js'
import { createMemoryService, installWebApiWhenReady } from './lib/webapi.js'
import { readAiGuide } from './lib/manual.js'
import { installHeart, formatHeartStatus } from './lib/heart.js'
import {
  appendAutoEvent, readRecentAutoEvents, sanitizeAutoEvent, MAX_VISIBLE_EVENTS,
} from './lib/events.js'

export const name = 'yu-memory-core'
export const inject = ['tools', 'systemPrompt']

const TEXT_OUT = {
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string' } },
  required: ['text'],
}

const OUTPUT = {
  schema: TEXT_OUT,
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

function shortTitle(s, n = 34) {
  const t = String(s ?? '').replace(/\s+/g, ' ')
  return t.length > n ? t.slice(0, n) + '…' : t
}

const EXEMPT_LABEL = { promise: '承诺', redline: '雷点', weight5: '权重5', identity: '身份类', listed: '手动列入' }
function reasonLabel(r) {
  return EXEMPT_LABEL[r] || r
}

export function apply(ctx, config = {}) {
  const baseCfg = normalizeConfig(config)
  ensureRoot(baseCfg.root)
  let cfg = effectiveConfig(baseCfg, baseCfg.root)

  // 自动事件先接着上次的记录：重启后「运行与设置」里仍能看到之前发生过什么。
  let lastAutoEvents = []
  try { lastAutoEvents = readRecentAutoEvents(cfg.root, { limit: MAX_VISIBLE_EVENTS }) } catch { lastAutoEvents = [] }
  const recordAutoEvent = (ev) => {
    const clean = sanitizeAutoEvent(ev)
    lastAutoEvents.push(clean)
    if (lastAutoEvents.length > MAX_VISIBLE_EVENTS) lastAutoEvents.splice(0, lastAutoEvents.length - MAX_VISIBLE_EVENTS)
    try { appendAutoEvent(cfg.root, clean) } catch { /* 事件留痕失败不影响召回、整理或心跳主流程 */ }
    return clean
  }

  // 7.1 启动钩子：自动重建索引+权重账本；可选当天首次自动备份（失败不阻断插件加载）
  let startupInfo = null
  try { startupInfo = runStartupHooks(cfg.root, cfg) } catch (e) {
    startupInfo = { ok: false, at: new Date().toISOString(), errors: [e.message], index: null, weights: null, backup: null }
  }

  // 8. 强制自动化：召回规则节 + 动态待办提醒 + 每轮自动预召回(pre-step) + 定时整理 + 间隔复核唤醒
  // getCfg 始终返回最新配置（memory_config 改了立即读到）。
  let autoHooks = { stats: {}, tickOnce: () => null }
  let apiInfo = { installed: false, reason: 'not initialized' }
  try {
    autoHooks = installAutoHooks(ctx, () => cfg, {
      onEvent: (ev) => { recordAutoEvent(ev) },
    })
  } catch (e) {
    autoHooks.stats = { lastError: { at: new Date().toISOString(), message: 'installAutoHooks: ' + e.message } }
  }

  // 11. 常驻心跳（第一版，可选）：程序心跳 → 内账 → 独处小模型攒心声 → 够念时叫主模型说一句。
  // 默认关闭（heart/config.json enabled=false）；由 memory_heart 明确打开才跑。
  let heartHooks = { stats: {}, tool: async () => '常驻心跳未装配。' }
  let heartError = null
  try {
    heartHooks = installHeart(ctx, () => cfg, {
      onEvent: (ev) => { recordAutoEvent(ev) },
    })
  } catch (e) {
    heartError = e && e.message ? e.message : String(e)
    heartHooks.stats = { lastError: 'installHeart: ' + heartError }
  }

  const statusTool = {
    name: 'memory_status',
    description: '查看记忆核心插件状态：新记忆库根目录、schema 版本、边界守卫与数据分区、候选/收料/挂念账/小账本的条数，以及强制自动化（自动整理/自动预召回）运行情况与最近自动事件。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUTPUT,
    async execute() {
      const mf = manifest(cfg.root)
      const root = assertAllowedRoot(cfg.root)
      const s = storeSummary(cfg.root)
      const lib = cardLibrarySummary(cfg.root)
      const lines = [
        '记忆核心：Step 1 地基 + Step 2 采集层 + Step 3 巩固层 + Step 4 检索层 + Step 5 挂念账（目的层）+ Step 6 存储层 + Step 7 自动化与包装 + Step 8 强制自动化（定时整理/间隔复核提醒/每轮自动预召回/动态提醒）+ Step 9 召回质量（停用词过滤/IDF 相关度排序/配额与冷却/指代词扩展/精简注入）+ Step 10 DSH 前端（记忆图书馆/复核收件箱/回忆测试台/挂念账/运行与设置）+ Step 11 常驻心跳（第一版，可选，默认关闭）',
        `数据根：${root}`,
        `schema 版本：${mf.schemaVersion}（插件约定 ${SCHEMA_VERSION}）`,
        `写入边界：程序目录、DSH 用户目录等 ${FORBIDDEN_ROOTS.length} 处禁区受边界守卫保护；记忆读写仅限当前数据根`,
        `记录概况：候选 ${s.candidates}（待定 ${s.candidatesOpen}）· 收料 ${s.collects}（排队 ${s.collectsQueued}）· 挂念 open ${s.pendingOpen} · 小账本 ${s.journalDays} 天 · 长期卡 锚点 ${lib.anchors} / 知识 ${lib.knowledge}（active ${lib.active}）`,
        '',
        '已约定的数据分区：',
        `  · ${PATHS.candidatesDir}/YYYY-MM-DD.jsonl  候选卡`,
        `  · ${PATHS.journalDir}/YYYY-MM-DD.md        当天小账本`,
        `  · ${PATHS.collectDir}/YYYY-MM-DD.jsonl     外部收料`,
        `  · ${PATHS.pending}                      挂念账（open/closed）`,
        `  · ${PATHS.anchorsDir}/<id>.md               长期锚点卡`,
        `  · ${PATHS.knowledgeEntriesDir}/<id>.md      长期知识条目`,
        `  · ${PATHS.usage}                       用到账 / 第二权重`,
        `  · ${PATHS.weights}                     权重账本（派生：综合分/豁免/沉底）`,
        `  · ${PATHS.consolidationLogDir}/YYYY-MM-DD.jsonl 巩固日志`,
        `  · ${PATHS.clusters} / ${PATHS.cues}        簇摘要与线索索引`,
        `  · ${PATHS.backupsDir}/                           备份`,
        `  · ${PATHS.config}                             面板可调阈值/开关（覆盖插件初始配置）`,
        '',
        formatStartupInfo(startupInfo),
        `前端接口：${apiInfo.installed ? '已挂载 ' + apiInfo.prefix : '未挂载（' + (apiInfo.reason || '未知原因') + '）'}`,
        `配置：${formatConfigReport(configReport(baseCfg, cfg.root)).split('\n')[2]}`,
        '',
        formatAutomationReport(cfg.root, cfg, autoHooks.stats),
        ...(lastAutoEvents.length ? ['最近自动事件：' + lastAutoEvents.slice(-6).map((e) => e.type === 'routine' ? `定时整理(${(e.actions || []).map((a) => a.type).join('+')})` : e.type).join('｜')] : []),
        '',
        ...formatHeartStatus(cfg.root, { live: heartHooks.stats || {} }).split('\n').slice(0, 4),
        '',
      '可用工具：memory_candidate（记候选卡）/ memory_lesson（记工作教训候选，知识卡胚子）/ memory_candidates（列候选）· memory_journal（写小账本）· memory_collect（收料排队）/ memory_collect_list（看收料）· memory_evening_screen（晚间初筛）/ memory_promote（早安转正）/ memory_demote_stale（降权区）/ memory_consolidation_log（巩固日志）· memory_recall（召回长期记忆）/ memory_mark_used（用到记账）· memory_pending_add（记挂念）/ memory_pending_list（看挂念账）/ memory_pending_close（挂念回写结果）· memory_weights（刷新权重账本）/ memory_exempt_list（看豁免名单）/ memory_rebuild_index（重建索引）/ memory_backup（备份新库）· memory_config（配置面板）· memory_heart（常驻心跳：状态/走一拍/独处整理/试验说话/开关/静音/调参）',
      ]
      return { text: lines.join('\n') }
    },
  }

  const guideTool = {
    name: 'memory_guide',
    description: '阅读随记忆核心插件内置的《给 AI 的记忆核心使用规约》：记忆层级、回话前/中/后怎么用、各工具的写入副作用、何时能替用户转正、隐私和反例。只读，不需要参数，不碰记忆库；第一次接管记忆或不熟悉某个工具时先看。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUTPUT,
    async execute() { return { text: readAiGuide() } },
  }

  const candidateTool = {
    name: 'memory_candidate',
    description: '记一张候选卡（白天碰到要紧事、聊到一半没聊完的事、值得隔夜再挑的事）：当场存下，等收工/早安巩固时再提名转正；只写当前记忆库。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        eventId: { type: 'string', description: '来源事件号（会话/消息/工具事件 id），必填。' },
        title: { type: 'string', description: '一句话标题，必填。' },
        body: { type: 'string', description: '事情正文，必填。' },
        source: { type: 'string', description: '来源，默认 chat。' },
        scene: { type: 'string', description: '场合（什么时候、什么场合）。' },
        topic: { type: 'string', description: '主题/主题团。' },
        clues: { type: 'string', description: '线索词，逗号分隔，最多 4 个。' },
        weightHint: { type: 'integer', description: '当时估计的重要度 1-5。' },
        tone: { type: 'string', description: `语气：${TONES.join('/')}，可不填。` },
      },
      required: ['eventId', 'title', 'body'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = addCandidate(cfg.root, {
          eventId: args.eventId,
          title: args.title,
          body: args.body,
          source: args.source,
          scene: args.scene,
          topic: args.topic,
          clues: args.clues,
          weightHint: args.weightHint,
          tone: args.tone || '',
        })
        const w = r.record.weightHint ? `weightHint=${r.record.weightHint}` : '未估重'
        return { text: `已记候选卡：${r.id}\n${r.record.title}（${w}${r.record.tone ? '，语气 ' + r.record.tone : ''}）\n文件：${cfg.root}\\${r.file.replaceAll('/', '\\')}` }
      } catch (e) {
        return { text: `候选卡没记上：${e.message}` }
      }
    },
  }

  const candidatesTool = {
    name: 'memory_candidates',
    description: '列出候选卡（按时间从新到旧），可按日期/状态筛选；用于收工/早安整理前先看全貌。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        day: { type: 'string', description: '只看某天 YYYY-MM-DD，不填看全部。' },
        status: { type: 'string', description: 'candidate / promoted / demoted / dropped，可不填。' },
        limit: { type: 'integer', description: '最多列几条，默认 10，上限 50。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const rows = listCandidates(cfg.root, { day: args.day, status: args.status, limit: args.limit ?? 10 })
        if (rows.length === 0) return { text: '没有匹配的候选卡。' }
        const lines = rows.map((r) => {
          const bits = [r.weightHint ? `w${r.weightHint}` : 'w-', r.tone || '无语气', r.eventId]
          const hint = r.kindHint === 'knowledge' ? '｜知识卡胚子' : ''
          return `- [${r.status}] ${r.id}｜${shortTitle(r.title)}${hint}｜${bits.join('｜')}｜${r.createdAt}`
        })
        return { text: `候选卡 ${rows.length} 条（来自 ${cfg.root}）：\n` + lines.join('\n') }
      } catch (e) {
        return { text: `候选卡没读出来：${e.message}` }
      }
    },
  }

  // v0.24 工作记忆第一版：把一次工作/实操里的可复用教训直接收成「知识卡胚子」候选。
  // 仍然是候选：绝不自动转正；复核表单会按 kindHint/预填字段，一键点头才写成正式知识条目。
  const lessonTool = {
    name: 'memory_lesson',
    description: '记一条工作/实操教训候选（知识卡胚子）——当一次任务收尾、踩坑修好、被纠正、验收通过，或用户明确说“以后记住这个做法”时，把这次经验里下次还能用的那一条留下来。只记可迁移、可验证、非显而易见、不依赖此人此事的教训；不记流水账和空话。必须写成去掉“我/他/今天”的通用规则：title 是简短标题；content 是一句可直接照做的规则；useWhen 说清下次什么时候适用；notWhen 可选但尽量写边界；section 是分区（如 工具使用/代码工程/沟通/工作方法）；source 写真实出处或验证（文件路径/报错/命令结果/用户反馈）；evidence 写这次踩坑或验证的具体经过。写入的是 candidate 候选，status=candidate，kindHint=knowledge；不会自动变长期记忆，要等复核/用户点头后 memory_promote 才入知识馆。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        eventId: { type: 'string', description: '来源事件号（本次会话/消息/工具事件 id），必填。' },
        title: { type: 'string', description: '知识卡标题，必填；写通用做法，不写“我今天学会了…”。' },
        content: { type: 'string', description: '一句话可搬走的规则，必填；下次遇到同类情况可以照着做。' },
        useWhen: { type: 'string', description: '何时适用（触发条件/任务类型/工具场景），必填。' },
        notWhen: { type: 'string', description: '何时不适用（边界/反例），可不填但尽量写。' },
        section: { type: 'string', description: '知识分区，默认 工作经验。' },
        tag: { type: 'string', description: '标签，如 工具/代码/流程。' },
        source: { type: 'string', description: '真实出处或验证依据，默认 work；可写文件、报错、测试结果等。' },
        evidence: { type: 'string', description: '这次的具体经过：踩了什么坑、怎么改、怎么验证有效。' },
        clues: { type: 'string', description: '线索词，逗号分隔，最多 4 个；下次同类任务可被自动召回。' },
        weightHint: { type: 'integer', description: '预估重要度 1-5，可省略（默认 3）。' },
      },
      required: ['eventId', 'title', 'content', 'useWhen'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const section = String(args.section || '工作经验').trim() || '工作经验'
        const source = String(args.source || 'work').trim() || 'work'
        const r = addCandidate(cfg.root, {
          eventId: args.eventId,
          title: args.title,
          body: args.content,
          content: args.content,
          kindHint: 'knowledge',
          section,
          tag: args.tag || '',
          useWhen: args.useWhen,
          notWhen: args.notWhen || '',
          source,
          evidence: args.evidence || '',
          scene: args.evidence || '',
          topic: section,
          clues: args.clues,
          weightHint: args.weightHint ?? 3,
          tone: '',
        })
        const rec = r.record
        return {
          text: `已记工作教训候选（知识卡胚子，仍是 candidate，未转正）：${r.id}\n` +
            `${rec.title}\n分区：${rec.section}${rec.tag ? '｜标签：' + rec.tag : ''}｜建议权重 w${rec.weightHint}｜适用：${shortTitle(rec.useWhen, 60)}\n` +
            `已预填为知识卡：内容、适用/不适用边界、出处、线索都存好了；复核时由用户点头，再 memory_promote（不传 kind 默认按知识条目转正）。`,
        }
      } catch (e) {
        return { text: `工作教训候选没记上：${e.message}` }
      }
    },
  }

  const journalTool = {
    name: 'memory_journal',
    description: '给当天小账本追加一条原始记录（按天归档，只追加不改旧行）。照日常习惯用：碰到想给今天留个印的事——用户近况、心情、工作或生活里的进展、计划约定、一起经历的小事或做成的事——就用一两句记下真实发生的（日常聊天 source 用 chat）；不是每条消息都记，也不必非等大事。查资料、随口瞎扯一般不单独记，真有想留的再顺手带一笔。小账本是当天轻记录，不等于长期卡；别逐句转录，一个话题通常合并一条，别为每句话多开一次工具回合。收工/早安初筛时它作为当天原料。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        eventId: { type: 'string', description: '来源事件号，必填。' },
        text: { type: 'string', description: '一句话记录，必填。' },
        source: { type: 'string', description: '来源，默认 chat。' },
        at: { type: 'string', description: '时间 ISO，可不填（默认现在）。' },
      },
      required: ['eventId', 'text'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = addJournalEntry(cfg.root, { eventId: args.eventId, text: args.text, source: args.source, at: args.at })
        return { text: `已写入小账本：${cfg.root}\\${r.file.replaceAll('/', '\\')}\n${r.line}` }
      } catch (e) {
        return { text: `小账本没写上：${e.message}` }
      }
    },
  }

  const collectTool = {
    name: 'memory_collect',
    description: '收料排队：把外部收来的资料（文章/图片/笔记）先记成一条 queued，不直接混进长期记忆，等整理时再挑。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '资料标题，必填。' },
        source: { type: 'string', description: '来源路径或 URL，必填。' },
        summary: { type: 'string', description: '一句话摘要。' },
        kind: { type: 'string', description: 'article / image / note / other，默认 note。' },
        clues: { type: 'string', description: '线索词，逗号分隔，最多 4 个。' },
      },
      required: ['title', 'source'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = addCollect(cfg.root, { title: args.title, source: args.source, summary: args.summary, kind: args.kind, clues: args.clues })
        return { text: `已收入排队：${r.id}\n${r.record.title}\n文件：${cfg.root}\\${r.file.replaceAll('/', '\\')}` }
      } catch (e) {
        return { text: `收料没记上：${e.message}` }
      }
    },
  }

  const collectListTool = {
    name: 'memory_collect_list',
    description: '查看收料队列（默认只看 queued，按收料时间倒序），用来决定哪些值得整理进候选/长期库。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', description: 'queued / reviewed / archived / all，默认 queued。' },
        limit: { type: 'integer', description: '最多列几条，默认 10，上限 50。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const rows = listCollects(cfg.root, { status: args.status || 'queued', limit: args.limit ?? 10 })
        if (rows.length === 0) return { text: '收料队列是空的。' }
        const lines = rows.map((r) => `- [${r.status}/${r.kind || 'note'}] ${r.id}｜${shortTitle(r.title)}｜${r.source}｜${r.addedAt}`)
        return { text: `收料 ${rows.length} 条：\n` + lines.join('\n') }
      } catch (e) {
        return { text: `收料没读出来：${e.message}` }
      }
    },
  }

  const eveningScreenTool = {
    name: 'memory_evening_screen',
    description: '晚间初筛（说晚安/收工的时候调用）：翻当天小账本、把当天还在 candidate 的候选卡全部提名，返回原料清单供复核；若昨晚没收工、今早补做，传昨天日期 day=昨天（日志记 auto-fill）。不会自动转正。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        day: { type: 'string', description: '要整理的日期 YYYY-MM-DD，默认今天；早安补昨晚就传昨天。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = initialReview(cfg.root, { day: args.day })
        const lines = []
        lines.push(r.catchUp
          ? `早安补做 ${r.forDay} 的初筛（当晚未收工）`
          : `晚间初筛 ${r.forDay}`)
        if (r.journalFound) {
          const raw = r.journal.trim()
          lines.push(`小账本 ${r.forDay}：\n${raw.length > 1800 ? raw.slice(0, 1800) + '\n…（已截断）' : raw}`)
        } else {
          lines.push(`小账本 ${r.forDay}：当天没有小账本记录。`)
        }
        if (r.nominations.length === 0) lines.push('当天没有待定候选卡。')
        else {
          lines.push(`当天候选 ${r.nominations.length} 条（全部提名）：`)
          for (const c of r.nominations) {
            const bits = [c.weightHint ? `w${c.weightHint}` : 'w-', c.tone || '无语气', c.eventId]
            lines.push(`- ${c.id}｜${shortTitle(c.title)}｜${bits.join('｜')}`)
          }
        }
        if (r.carriedOver.length > 0) {
          lines.push(`历史上还没定的候选 ${r.carriedOver.length} 条（也一并带上，7 天没选中会降权）：`)
          for (const c of r.carriedOver.slice(0, 10)) {
            lines.push(`- ${c.id}｜${shortTitle(c.title)}｜${c.createdAt}`)
          }
          if (r.carriedOver.length > 10) lines.push(`…还有 ${r.carriedOver.length - 10} 条`)
        }
        lines.push(`已写巩固日志：${r.log.action}（forDay ${r.forDay}）。下一步：由用户复核，对值得留的逐条调用 memory_promote 定 weight/tone/主题并转正；早安时再调用 memory_demote_stale 把过期未选中的候选降权。`)
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `初筛没做成：${e.message}` }
      }
    },
  }

  const promoteTool = {
    name: 'memory_promote',
    description: '早安转正（睡觉整理第二步）：复核后把一张 candidate 候选转正进长期库——定 weight(1-5)、tone、主题、线索，新建锚点卡 anchors/<id>.md 或知识条目 knowledge/entries/<id>.md（kind=anchor|knowledge|both，默认 anchor）；只新建不覆盖，候选追加 promoted 快照并写巩固日志。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        candidateId: { type: 'string', description: '要转正的候选卡 id，必填。' },
        weight: { type: 'integer', description: '最终第一权重 1-5，必填。' },
        kind: { type: 'string', description: 'anchor（锚点卡）/ knowledge（知识条目）/ both，默认 anchor。' },
        title: { type: 'string', description: '卡片标题，不填沿用候选标题。' },
        body: { type: 'string', description: '锚点/知识正文，不填沿用候选正文。' },
        tone: { type: 'string', description: '语气：笑/认真/生气/无奈/撒娇/空，不填沿用候选。' },
        topic: { type: 'string', description: '主题/主题团。' },
        scene: { type: 'string', description: '场合。' },
        clues: { type: 'string', description: '线索词，逗号分隔，最多 4 个。' },
        exempt: { type: 'string', description: '豁免：none/promise/redline/weight5/identity；weight=5 默认 weight5。' },
        section: { type: 'string', description: '仅知识条目：分区（如 绘画/像素画）。' },
        tag: { type: 'string', description: '仅知识条目：标签。' },
        source: { type: 'string', description: '仅知识条目：出处。' },
        useWhen: { type: 'string', description: '仅知识条目：何时适用。' },
        notWhen: { type: 'string', description: '仅知识条目：何时不适用。' },
        content: { type: 'string', description: '仅知识条目：正文（一句话道理）。' },
        cardId: { type: 'string', description: '可选：指定锚点卡 id，不填自动生成。' },
        knowledgeId: { type: 'string', description: '可选：指定知识条目 id，不填自动生成。' },
      },
      required: ['candidateId', 'weight'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = promoteCandidate(cfg.root, args)
        const lines = r.cards.map((c) => `- ${c.kind === 'anchor' ? '锚点卡' : '知识条目'}：${c.id} → ${cfg.root}\\${c.rel.replaceAll('/', '\\')}`)
        lines.push(`候选 ${r.candidateId} 已转为 promoted（weight ${r.candidate.weight}，tone ${r.candidate.tone || '无'}，主题 ${r.candidate.topic || '未定'}）。`)
        lines.push(`已写巩固日志 promote ${r.logs.length} 条。`)
        return { text: '转正完成：\n' + lines.join('\n') }
      } catch (e) {
        return { text: `转正没做成：${e.message}` }
      }
    },
  }

  const demoteTool = {
    name: 'memory_demote_stale',
    description: '降权区：把超过配置 demoteDays 天仍没被选中的候选卡追加 demoted 快照降权沉底（不删、原文保留），并写巩固日志；早安整理转正之后调用。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUTPUT,
    async execute() {
      try {
        const r = demoteStale(cfg.root, { demoteDays: cfg.demoteDays })
        if (r.demoted.length === 0) return { text: `降权区：没有超过 ${cfg.demoteDays} 天仍待定的候选，无需降权。` }
        const lines = r.demoted.map((c) => `- ${c.id}｜${shortTitle(c.title)}｜降权沉底（原文件保留，不删）`)
        return { text: `已降权 ${r.demoted.length} 条（超过 ${cfg.demoteDays} 天未被选中）：\n` + lines.join('\n') + `\n已写巩固日志 demote ${r.logs.length} 条。` }
      } catch (e) {
        return { text: `降权没做成：${e.message}` }
      }
    },
  }

  const consolidationLogTool = {
    name: 'memory_consolidation_log',
    description: '查看巩固日志（初筛/早安补做/转正/降权），可按日期筛选、默认最近 20 条；早安时可先查昨晚是否做过初筛，没做就用 memory_evening_screen 传昨天补做。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        day: { type: 'string', description: '只看某天 YYYY-MM-DD 的巩固日志，不填看最近全部。' },
        limit: { type: 'integer', description: '最多列几条，默认 20，上限 100。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const rows = listConsolidationLog(cfg.root, { day: args.day, limit: args.limit ?? 20 })
        const last = lastInitialReview(cfg.root)
        const head = last
          ? `最近一次初筛/补做：action=${last.action}，forDay=${last.forDay || '?'}，at=${last.at}`
          : '还没有初筛记录。'
        if (rows.length === 0) return { text: head + '\n所选范围内没有巩固日志。' }
        const lines = rows.map((r) => {
          const target = [r.candidateId ? `候选 ${r.candidateId}` : '', r.cardId ? `卡片 ${r.cardId}` : ''].filter(Boolean).join(' → ')
          return `- [${r.action}] ${r.at}${r.forDay ? `（forDay ${r.forDay}）` : ''}${target ? `｜${target}` : ''}${r.note ? `｜${r.note}` : ''}`
        })
        return { text: head + `\n巩固日志 ${rows.length} 条：\n` + lines.join('\n') }
      } catch (e) {
        return { text: `巩固日志没读出来：${e.message}` }
      }
    },
  }

  const recallTool = {
    name: 'memory_recall',
    description: '前置召回（回话前/主动说话前调用）：从当前话与图片描述抽线索（过滤停用词/单字并合并子串），先用线索去对主题/关键词/正文缩小范围（按稀有词权重高、相关度优先，同相关再看综合分与豁免优先），取 top-k 张长期卡片全文（默认取配置 recallTopK，相关度门槛 recallMinRelevance 默认 0.3）；同时一并带出挂念账里 open 的挂念（醒来/收工先翻）。只把被展示的卡记 shown，不记 used；不改卡片原文。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '当前这句话、话题或图片的文字描述，用来抽线索；可只传这个。' },
        clues: { type: 'string', description: '可选：直接给的线索词（逗号分隔），会优先用。' },
        topK: { type: 'integer', description: '最多取几张卡片全文，默认取配置 recallTopK，上限 20。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
    const r = recall(cfg.root, { text: args.text || '', clues: args.clues, topK: args.topK, cfg, expandTasks: true })
        const head = `召回线索：${r.clues.length ? r.clues.join('、') : '（无）'} ｜ 命中 ${r.matchedCount} / 长期卡 ${r.activeCount} 张 ｜ 取前 ${r.top.length} 张（最多 ${r.topK}）`
        const lines = [head]
        if (r.pendingOpenTotal > 0) {
          lines.push(`挂念账 open ${r.pendingOpenTotal} 条（醒来/收工先翻，目的别丢）：`)
          for (const p of r.pendingOpen) {
            const bits = [p.id, shortTitle(p.title), `起于 ${p.openedAt}`]
            if (p.clues && p.clues.length) bits.push(`线索 ${p.clues.join('、')}`)
            if (p.matched) bits.push('命中当前线索')
            lines.push(`- ${bits.join('｜')}`)
          }
          if (r.pendingOpenTotal > r.pendingOpen.length) lines.push(`…还有 ${r.pendingOpenTotal - r.pendingOpen.length} 条（用 memory_pending_list 看全）`)
        } else {
          lines.push('挂念账 open 0 条。')
        }
        if (r.top.length === 0) {
          lines.push('', '没有召回相关的长期卡片；没想起来就直说，不要编。')
          return { text: lines.join('\n') }
        }
        r.top.forEach((it, i) => {
          const c = it.card
          const kind = c.kind === 'anchor' ? '锚点' : '知识'
          const bits = [`[${kind}] ${c.id}`, shortTitle(c.title), `w${c.weight}`]
          if (c.tone) bits.push(`语气${c.tone}`)
          if (c.topic) bits.push(`主题${c.topic}`)
          if (c.section) bits.push(`分区${c.section}`)
          if (c.exemptFlag) bits.push('豁免')
          lines.push('')
          lines.push(`${i + 1}. ${bits.join('｜')}｜综合 ${it.score.total}（第一 ${it.score.first}，用到 +${it.score.second}，衰减 ${it.score.decay}）${it.hits.length ? `｜命中：${it.hits.join('、')}` : ''}`)
          if (c.useWhen) lines.push(`适用：${c.useWhen}`)
          if (c.notWhen) lines.push(`不适用：${c.notWhen}`)
          lines.push(c.body)
        })
        lines.push('', '以上只是召回候选，不替你决定；只有真正写进回答或决定时才用 memory_mark_used 记 +1（光被搜出来不算用上）。')
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `召回没做成：${e.message}` }
      }
    },
  }

  const markUsedTool = {
    name: 'memory_mark_used',
    description: '用到记账（第二权重）：只有真正把某张长期卡片写进回答或决定时才调用，used +1；同一对话同一张卡只算一次（靠 conversationId 去重），光被召回不算用上。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cardId: { type: 'string', description: '被用上的卡片 id（锚点卡或知识条目），必填。' },
        conversationId: { type: 'string', description: '当前对话/会话 id，用于同对话同卡只算一次，必填。' },
      },
      required: ['cardId', 'conversationId'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = markUsed(cfg.root, { cardId: args.cardId, conversationId: args.conversationId }, cfg)
        if (r.already) {
          return { text: `这张卡（${r.cardId}）在当前对话已记过一次用上，不重复 +1；当前 used=${r.entry.used}，第二权重 +${r.second.toFixed(2)}。` }
        }
        return { text: `已记用上：${r.cardId}｜used=${r.entry.used}｜第二权重 +${r.second.toFixed(2)}｜对话 ${r.conversationId}` }
      } catch (e) {
        return { text: `用到没记上：${e.message}` }
      }
    },
  }

  const pendingAddTool = {
    name: 'memory_pending_add',
    description: '记一条挂念（open）：当时没说完、想跟进、该问的事，带来源事件号与线索，有始有终；只追加不改旧记录，只写新库。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '挂念的事，一句话标题，必填。' },
        sourceEventId: { type: 'string', description: '来源事件号（从哪句话/哪件事起念），必填。' },
        body: { type: 'string', description: '补充说明，可不填。' },
        clues: { type: 'string', description: '线索词，逗号分隔，最多 4 个。' },
      },
      required: ['title', 'sourceEventId'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = addPending(cfg.root, { title: args.title, sourceEventId: args.sourceEventId, body: args.body, clues: args.clues })
        const clueText = r.record.clues && r.record.clues.length ? `，线索 ${r.record.clues.join('、')}` : ''
        return { text: `已记挂念：${r.id}\n${r.record.title}（open${clueText}）\n来源事件：${r.record.sourceEventId}\n文件：${cfg.root}\\${r.file.replaceAll('/', '\\')}` }
      } catch (e) {
        return { text: `挂念没记上：${e.message}` }
      }
    },
  }

  const pendingListTool = {
    name: 'memory_pending_list',
    description: '查看挂念账（默认只看 open，按起念时间倒序）；醒来/收工先翻，open 是还没结果的挂念，closed 带结果摘要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', description: 'open / closed / all，默认 open。' },
        limit: { type: 'integer', description: '最多列几条，默认 20，上限 100。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const rows = listPending(cfg.root, { status: args.status || 'open', limit: args.limit ?? 20 })
        if (rows.length === 0) return { text: `挂念账（${args.status || 'open'}）是空的。` }
        const lines = rows.map((p) => {
          const bits = [`[${p.status}] ${p.id}`, shortTitle(p.title), `起于 ${p.openedAt}`]
          if (p.clues && p.clues.length) bits.push(`线索 ${p.clues.join('、')}`)
          if (p.status === 'closed') bits.push(`结果：${shortTitle(p.result || '', 60)}`)
          return `- ${bits.join('｜')}`
        })
        return { text: `挂念账 ${rows.length} 条：\n` + lines.join('\n') }
      } catch (e) {
        return { text: `挂念账没读出来：${e.message}` }
      }
    },
  }

  const pendingCloseTool = {
    name: 'memory_pending_close',
    description: '挂念回写（有始有终）：把一条 open 挂念追加 closed 快照并写结果摘要；默认同时沉淀一张候选卡（等收工/早安巩固复核转正），remember=false 可只了结不沉淀。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '要了结的挂念 id，必填。' },
        result: { type: 'string', description: '行动后的结果摘要，必填。' },
        remember: { type: 'boolean', description: '是否同时沉淀一张候选卡，默认 true。' },
      },
      required: ['id', 'result'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = closePending(cfg.root, { id: args.id, result: args.result, remember: args.remember })
        const lines = [
          `已了结挂念：${r.record.id}｜${r.record.title}`,
          `结果：${r.record.result}`,
        ]
        if (r.candidateId) lines.push(`已沉淀候选卡：${r.candidateId}（等收工/早安巩固复核转正）`)
        else lines.push('未沉淀候选卡（remember=false）。')
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `挂念没回写成：${e.message}` }
      }
    },
  }

  const weightsTool = {
    name: 'memory_weights',
    description: `刷新并查看权重账本（Step 6 存储层）：把 active 长期卡按综合分（weight + 用到次数 + 衰减，豁免为 0 衰减）排序，列出用到计数、上次使用时间、第二权重、衰减、综合分、豁免与沉底情况；派生写入 usage/weights.json，原始 weight 不删不改。`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', description: '最多列几张，默认 20，上限 100。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = buildWeightLedger(cfg.root, { cfg })
        const s = r.doc.summary
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 100) : 20
        const rows = r.doc.cards.slice(0, limit)
        const lines = [`权重账本：长期卡 ${s.active} 张｜豁免 ${s.exempt}｜沉底 ${s.sinking}｜已刷新 ${cfg.root}\\usage\\weights.json`]
        if (rows.length === 0) {
          lines.push('长期卡库还是空的：先转正几张卡再来看账本。')
          return { text: lines.join('\n') }
        }
        lines.push(`（按综合分降序，少用的沉底；每 ${cfg.decayDays} 天没用到 -${cfg.decayStep}，封顶 -${cfg.decayCap}；用到一次 +${cfg.useBonus}，封顶 +${cfg.useCap}）`)
        for (const c of rows) {
          const kind = c.kind === 'anchor' ? '锚点' : '知识'
          const bits = [
            `${c.rank}. [${kind}] ${c.id}`, shortTitle(c.title), `原始w${c.weight}`,
            `用到${c.used}(+${c.second.toFixed(2)})`, `衰减${c.decay.toFixed(2)}`, `综合${c.total.toFixed(2)}`,
          ]
          bits.push(c.lastUsedAt ? `上次用 ${c.lastUsedAt}` : '从未用')
          if (c.exempt) bits.push(`豁免·${reasonLabel(c.exemptReason)}`)
          if (c.sinking) bits.push('沉底中')
          lines.push('- ' + bits.join('｜'))
        }
        if (r.doc.cards.length > rows.length) lines.push(`…还有 ${r.doc.cards.length - rows.length} 条，账本全文在 ${cfg.root}\\usage\\weights.json`)
        if (r.warnings.length) lines.push('警告：' + r.warnings.join('；'))
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `权重账本没做成：${e.message}` }
      }
    },
  }

  const exemptListTool = {
    name: 'memory_exempt_list',
    description: '查看豁免名单（Step 6.4）：承诺、雷点、weight 5、身份类（名字/称呼/关系/自我认知）——永不参与衰减；只读长期卡，不改卡片。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUTPUT,
    async execute() {
      try {
        const r = listExemptions(cfg.root)
        if (r.rows.length === 0) return { text: '豁免名单目前是空的。' }
        const lines = r.rows.map((c) => `- [${reasonLabel(c.reason)}] ${c.kind === 'anchor' ? '锚点' : '知识'} ${c.id}｜${shortTitle(c.title)}｜w${c.weight}${c.topic ? `｜主题 ${c.topic}` : ''}`)
        return { text: `豁免名单 ${r.rows.length} 张（不参与衰减，守住的记忆）：\n` + lines.join('\n') }
      } catch (e) {
        return { text: `豁免名单没读出来：${e.message}` }
      }
    },
  }

  const rebuildIndexTool = {
    name: 'memory_rebuild_index',
    description: '重建长期卡索引（Step 6.5）：从 active 锚点/知识卡重算主题簇 clusters.json 与线索 cues.json（派生文件，可原子重算；不改卡片原文）。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUTPUT,
    async execute() {
      try {
        const r = rebuildIndex(cfg.root)
        const lines = [
          `索引已重建：长期卡 ${r.cardCount} 张 → 主题簇 ${r.clusterCount} 个、线索 ${r.cueCount} 条`,
          `已写 ${r.files.clusters}、${r.files.cues}`,
        ]
        if (r.warnings.length) lines.push('警告：' + r.warnings.join('；'))
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `索引没重建：${e.message}` }
      }
    },
  }

  const backupTool = {
    name: 'memory_backup',
    description: '备份新记忆库（Step 6.5）：把当前数据根（不含 backups/ 自身）复制到 backups/backup-YYYYMMDD-HHMMSS[-label]/，附 BACKUP.json 清单；只新建不覆盖、不动旧备份、不写入数据根之外。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        label: { type: 'string', description: '可选标签（如 改版前），会拼进备份文件夹名。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = backupStore(cfg.root, { label: args.label })
        return { text: `已备份新库：${cfg.root}\\${r.dir.replaceAll('/', '\\')}｜${r.files} 个文件｜约 ${(r.bytes / 1024).toFixed(1)} KB\n只增不删：不覆盖、不动旧备份；新备份完整留在数据根内。` }
      } catch (e) {
        return { text: `备份没做成：${e.message}` }
      }
    },
  }

  const configTool = {
    name: 'memory_config',
    description: '配置与面板（Step 7.2 / Step 8 / Step 9）：查看/调整记忆核心阈值与开关，覆盖项写到新库 config.json 并立即对后续工具生效；数据根 root 只读不改。可调项：recallTopK / recallClueLimit / recallMinRelevance / recallExemptQuota / recallTopicQuota / recallCooldownMinutes / useBonus / useCap / decayDays / decayStep / decayCap / demoteDays / autoIndex / autoBackupOnStart / recallHook / autoOrganize / autoRecall / eveningHour / reviewGapHours。action=get（看全部）/ set（改一项，传 key 与 value）/ reset（清空覆盖恢复初始配置）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'reset'], description: '默认 get。' },
        key: { type: 'string', description: 'set 时的配置项名（如 decayDays、recallTopK、autoBackupOnStart）。' },
        value: { type: 'string', description: 'set 时的新值，统一用字符串传（如 "10" / "true"）。' },
      },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const action = args.action || 'get'
        if (action === 'get') {
          return { text: formatConfigReport(configReport(baseCfg, cfg.root)) }
        }
        if (action === 'set') {
          if (!args.key) throw new Error('set 需要 key（可调项见 action=get）')
          if (args.value === undefined || args.value === null) throw new Error('set 需要 value')
          const rep = setConfigOverride(cfg.root, baseCfg, args.key, args.value)
          cfg = effectiveConfig(baseCfg, cfg.root)
          const note = ['recallHook', 'eveningHour'].includes(args.key) ? '\n提示：这一项在插件重载/重启后完全生效（自动整理开关、复核间隔立即生效）。' : ''
          return { text: `已设置 ${args.key} = ${rep.effective[args.key]}（立即生效）` + note + '\n' + formatConfigReport(rep) }
        }
        if (action === 'reset') {
          const rep = resetConfigOverrides(cfg.root, baseCfg)
          cfg = effectiveConfig(baseCfg, cfg.root)
          return { text: '已清空面板覆盖项，恢复插件初始配置。\n' + formatConfigReport(rep) }
        }
        throw new Error('action 只能是 get / set / reset')
      } catch (e) {
        return { text: `配置没改成：${e.message}` }
      }
    },
  }

  const heartTool = {
    name: 'memory_heart',
    description: '常驻心跳（Step 11 第一版，可选，默认关闭）：程序每 5 分钟走一拍（不调模型），沉默时只涨“念”并数“悬/攒”；他安静够久时用一个小模型独处写下“心里的天气”和想说的话（心声）；沉默够久、不在安静时段、次数/间隔都守规矩时，才叫醒主会话主动说一句很短的真心话；主动说过一次后等他回话，绝不连发。action：status（看内账）/ beat（手动走一拍）/ reflect（强制独处整理一次）/ speak（强制触发一次主动消息试验）/ enable / disable / snooze（静音，需 minutes）/ resume / set（调参数 key、value，如 tickMinutes、nianThreshold、maxSpeaksPerDay、idleReflectAfterMinutes、busyMode、provider、model）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'beat', 'reflect', 'speak', 'enable', 'disable', 'snooze', 'resume', 'set'], description: '默认 status。' },
        minutes: { type: 'integer', description: 'snooze 时静音多少分钟（默认 120）。' },
        key: { type: 'string', description: 'set 时的参数名。' },
        value: { type: 'string', description: 'set 时的值（数字/布尔也按字符串传，如 "10" / "true"）。' },
      },
    },
    output: OUTPUT,
    async execute(args = {}) {
      if (!heartHooks || typeof heartHooks.tool !== 'function') return { text: '常驻心跳未装配：' + (heartError || '未知原因') }
      return { text: await heartHooks.tool(args || {}) }
    },
  }

  for (const tool of [
    statusTool, guideTool, candidateTool, lessonTool, candidatesTool, journalTool, collectTool, collectListTool,
    eveningScreenTool, promoteTool, demoteTool, consolidationLogTool, recallTool, markUsedTool,
    pendingAddTool, pendingListTool, pendingCloseTool,
    weightsTool, exemptListTool, rebuildIndexTool, backupTool,
    configTool, heartTool,
  ]) {
    ctx.tools.register(tool)
  }

  // 记忆核心前端 API：与上面的工具共用同一个 cfg 闭包；修改设置后这里更新 cfg，定时任务下一分钟就按新值跑。
  try {
    const service = createMemoryService({
      baseCfg,
      getCfg: () => cfg,
      setCfg: (next) => { cfg = next },
      getLive: () => autoHooks.stats || {},
      getEvents: () => {
        try {
          const fromDisk = readRecentAutoEvents(cfg.root, { limit: MAX_VISIBLE_EVENTS })
          return fromDisk.length || lastAutoEvents.length === 0 ? fromDisk : lastAutoEvents.slice(-MAX_VISIBLE_EVENTS)
        } catch { return lastAutoEvents.slice(-MAX_VISIBLE_EVENTS) }
      },
      recordEvent: recordAutoEvent,
      getStartup: () => ({ ...(startupInfo || {}), webApi: apiInfo }),
    })
    // 冷启动就绪顺序不固定：若 webServer 尚未出现，局部 inject 会在它就绪后再挂接口。
    apiInfo = installWebApiWhenReady(ctx, service, (info) => { apiInfo = info })
  } catch (e) {
    apiInfo = { installed: false, reason: 'init: ' + e.message }
  }
}

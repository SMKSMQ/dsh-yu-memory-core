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
import { recall, markUsed, markUsedMany } from './lib/retrieve.js'
import { recallSmart } from './lib/vector-index.js'
import {
  addPending, listPending, closePending, updatePending, markPendingReminded, voidPending,
  pendingView, PENDING_STATE_LABEL,
} from './lib/pending.js'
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
import {
  recordRecallShadow, recordUseShadow, formatShadowReport, SHADOW_DIR,
} from './lib/activation-shadow.js'
import { recordEvidenceShadow, EVIDENCE_SHADOW_DIR } from './lib/evidence-shadow.js'
import { buildRecallQuery } from './lib/rerank.js'
import {
  WM1_LOG_PATH, writeRecentState, rollbackRecentState, formatRecentStateReport,
  formatRecentStateHistory, recentStateAt,
} from './lib/wm1.js'
import {
  markEmotionalPeak, formatEmotionalPeak, peakFirstSort,
} from './lib/emotional-peak.js'
import {
  addVisualCard, searchVisualCards, listVisualCards, removeVisualCard, formatVisualHit,
} from './lib/visual-card.js'
import {
  ensureSessionMode, getSessionMode, sessionIdsOf, modeLabel,
} from './lib/mode-state.js'
import { readModeContext, modeAllowsCard } from './lib/mode-read.js'
import { readNoteStyleRows, foldNoteStyleRows, decoratePendingNote } from './lib/note-style.js'
import {
  runAutoConsolidation, loadAutoConsolidateState, maybeIdleAutoConsolidate,
} from './lib/auto-consolidate.js'
import {
  readAutoPolicy, writeAutoPolicy, formatAutoPolicyReport,
  autoAssignMissing, reclassifyCardBucket, attributionSummary,
  SHARED_CATEGORY_IDS,
} from './lib/mode-auto.js'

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
  // MODE-3：自动固化跟随“对话沉默超过设定间隔后的自动整理”触发，不在启动后或每几分钟定时转正。
  const autoConsolidateLive = { running: false, lastRunAt: null, lastPromoted: 0, lastError: null, lastSkipped: null, lastSilenceAt: null }
  try {
    autoHooks = installAutoHooks(ctx, () => cfg, {
      onEvent: (ev) => { recordAutoEvent(ev) },
      onIdleConsolidate: async (now) => {
        if (autoConsolidateLive.running) return
        autoConsolidateLive.running = true
        try {
          let selection = null
          try { selection = resolveAutoSelection() } catch { selection = null }
          const r = await maybeIdleAutoConsolidate(cfg.root, getPluginService('llm'), {
            now, getSelection: () => selection, cfg,
          })
          autoConsolidateLive.lastSkipped = r.skipped || null
          if (!r.skipped) {
            autoConsolidateLive.lastRunAt = (now instanceof Date ? now : new Date(now)).toISOString()
            autoConsolidateLive.lastPromoted = (r.promoted || []).length
            autoConsolidateLive.lastSilenceAt = r.silenceAt || null
            autoConsolidateLive.lastError = r.errors && r.errors.length ? JSON.stringify(r.errors).slice(0, 300) : null
            recordAutoEvent({ type: 'auto-consolidate', mode: 'idle', promoted: autoConsolidateLive.lastPromoted, kept: (r.kept || []).length, errors: (r.errors || []).length })
          } else if (r.skipped === 'no_model_route' || r.skipped === 'no_llm') {
            autoConsolidateLive.lastSkipped = r.skipped
          }
        } catch (e) {
          autoConsolidateLive.lastError = 'auto-consolidate: ' + (e && e.message ? e.message : String(e))
        } finally {
          autoConsolidateLive.running = false
        }
      },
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
      '可用工具：memory_candidate（记候选卡）/ memory_lesson（记工作教训候选，知识卡胚子）/ memory_candidates（列候选）· memory_journal（写小账本）· memory_collect（收料排队）/ memory_collect_list（看收料）· memory_evening_screen（晚间初筛）/ memory_emotional_peak（MEM-2：复核时给候选标/清情感峰值与一句为何要紧）/ memory_promote（早安转正）/ memory_demote_stale（降权区）/ memory_consolidation_log（巩固日志）· memory_recall（召回长期记忆）/ memory_mark_used（用到记账）· memory_pending_add（记挂念）/ memory_pending_list（看挂念账与状态）/ memory_pending_update（改挂念时机/状态/证据）/ memory_pending_remind（记挂念已提）/ memory_pending_close（挂念回写结果与证据）/ memory_pending_void（挂念作废）· memory_weights（刷新权重账本）/ memory_exempt_list（看豁免名单）/ memory_rebuild_index（重建索引）/ memory_backup（备份新库）· memory_config（配置面板）· memory_heart（常驻心跳：状态/走一拍/独处整理/试验说话/开关/静音/调参）· memory_recent_state（WM-1 近期状态：读/写/回退/历史）· memory_visual_card（MM-1 画面卡小试点：加/查/列/删，只存派生摘要与原图指针）',
        `WM-1 近期状态层：${WM1_LOG_PATH}（整份快照只追加、旧快照可回退；3–8 行，带来源指针与有效期；只作语境提示，过期/未生效不注入；记忆核心工具 memory_recent_state 读写）`,
        'MEM-2 情感峰值轻标记：候选卡可选 emotionalPeak（true/false）与 peakWhy（为何要紧，最多 120 字）；复核工具 memory_emotional_peak 标/清，只追加候选快照，不改原文、权重、到期、转正或召回；转正成锚点卡时保留 emotional_peak / peak_why 字段，仅作复核标签，不当事实证据。',
        `MM-1 画面卡小试点：${PATHS.visualCardsDir}/<id>.json（只存场景摘要、氛围/人物标签与原图指针；原图不复制、不进默认召回；用 memory_visual_card 加/查/列/删，原图丢失/改变自动失效，删派生卡不删原图）`,
        `ACT-1 影子日志：${SHADOW_DIR}/YYYY-MM-DD.jsonl（只追加、只读；不改召回，用 memory_activation_shadow 看汇总）`,
        `REF-1 证据/拒答影子日志：${EVIDENCE_SHADOW_DIR}/YYYY-MM-DD.jsonl（只追加、只读；不改召回与回答；汇总脚本 scripts/evidence_shadow_report.mjs）`,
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
    description: '记一张候选卡（白天碰到要紧事、聊到一半没聊完的事、值得隔夜再挑的事）：当场存下；收工时插件自动固化会判断是否转正，用户可纠正；只写当前记忆库。',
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
        const rows = listCandidates(cfg.root, { day: args.day, status: args.status, limit: args.limit ?? 10 }).sort(peakFirstSort)
        if (rows.length === 0) return { text: '没有匹配的候选卡。' }
        const lines = rows.map((r) => {
          const bits = [r.weightHint ? `w${r.weightHint}` : 'w-', r.tone || '无语气', r.eventId]
          const hint = r.kindHint === 'knowledge' ? '｜知识卡胚子' : ''
          const peak = r.emotionalPeak === true ? `｜★情感峰值：${shortTitle(r.peakWhy || '', 40)}` : ''
          return `- [${r.status}] ${r.id}｜${shortTitle(r.title)}${hint}${peak}｜${bits.join('｜')}｜${r.createdAt}`
        })
        return { text: `候选卡 ${rows.length} 条（来自 ${cfg.root}）：\n` + lines.join('\n') }
      } catch (e) {
        return { text: `候选卡没读出来：${e.message}` }
      }
    },
  }

  // MEM-2（v0.34）情感峰值轻标记：只加一个复核标签，不做情绪打分或状态机。
  const emotionalPeakTool = {
    name: 'memory_emotional_peak',
    description: 'MEM-2 情感峰值轻标记：晚间复核候选时，给一张待定候选卡标上/取消 emotional_peak（有/无），并写一句为何要紧（最多 120 字）。只追加候选快照；不改原文、权重、到期时间、转正结果或召回，也不替你做转正决定；有/无标签不是情绪打分，不能当事实证据。只在复核时用，不必每轮给情绪挂钩；过段时间发现标记没用就取消。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        candidateId: { type: 'string', description: '待定候选卡 id，必填。' },
        emotionalPeak: { type: 'boolean', description: 'true 标为情感峰值（默认），false 取消标记。' },
        peakWhy: { type: 'string', description: '为何要紧，一句话，最多 120 字；标为 true 时必填。' },
      },
      required: ['candidateId'],
    },
    output: OUTPUT,
    async execute(args = {}) {
      try {
        const r = markEmotionalPeak(cfg.root, {
          candidateId: args.candidateId,
          emotionalPeak: args.emotionalPeak !== false,
          peakWhy: args.peakWhy,
        })
        if (!r.changed) return { text: `没有改动：候选 ${r.candidateId} 的情感峰值标记本来就是这样。` }
        if (r.candidate.emotionalPeak === true) {
          return { text: `已标情感峰值：${r.candidateId}｜${r.candidate.title}\n为何要紧：${r.candidate.peakWhy}\n（只追加了一条候选快照；原文、权重、召回都没动；转不转正仍由复核点头。）` }
        }
        return { text: `已取消情感峰值标记：${r.candidateId}｜${r.candidate.title}\n（只追加了一条候选快照；原文、权重、召回都没动。）` }
      } catch (e) {
        return { text: `情感峰值标记没记上：${e.message}` }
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
    description: '给当天小账本追加一条原始记录（按天归档，只追加不改旧行）。小账本只保留最近 7 天（可在配置里改保留天数），超期日期会先自动完成初筛登记，再清理原文；候选、长期卡和挂念不受影响。照日常习惯用：碰到想给今天留个印的事——用户近况、心情、工作或生活里的进展、计划约定、一起经历的小事或做成的事——就用一两句记下真实发生的（日常聊天 source 用 chat）；不是每条消息都记，也不必非等大事。查资料、随口瞎扯一般不单独记，真有想留的再顺手带一笔。小账本是当天轻记录，不等于长期卡；别逐句转录，一个话题通常合并一条，别为每句话多开一次工具回合。收工/早安初筛时它作为当天原料。',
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
    async execute(args, exec) {
      try {
        const ids = sessionIdsOf(exec && exec.agent ? exec.agent : null)
        const mode = ids.sessionId
          ? ensureSessionMode(cfg.root, ids.sessionId, { parentSessionId: ids.parentSessionId || null, source: 'tool:journal', at: new Date() }).mode
          : null
        const r = addJournalEntry(cfg.root, { eventId: args.eventId, text: args.text, source: args.source, at: args.at, mode })
        return { text: `已写入小账本：${cfg.root}\\${r.file.replaceAll('/', '\\')}${mode ? `｜模式 ${modeLabel(mode)}` : ''}\n${r.line}` }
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
            const peak = formatEmotionalPeak(c) ? `｜${formatEmotionalPeak(c)}` : ''
            lines.push(`- ${c.id}｜${shortTitle(c.title)}｜${bits.join('｜')}${peak}`)
          }
        }
        if (r.carriedOver.length > 0) {
          lines.push(`历史上还没定的候选 ${r.carriedOver.length} 条（也一并带上，7 天没选中会降权）：`)
          for (const c of r.carriedOver.slice(0, 10)) {
            const peak = formatEmotionalPeak(c) ? `｜${formatEmotionalPeak(c)}` : ''
            lines.push(`- ${c.id}｜${shortTitle(c.title)}｜${c.createdAt}${peak}`)
          }
          if (r.carriedOver.length > 10) lines.push(`…还有 ${r.carriedOver.length - 10} 条`)
        }
        lines.push(`已写巩固日志：${r.log.action}（forDay ${r.forDay}）。下一步：由鱼复核，对值得留的逐条调用 memory_promote 定 weight/tone/主题并转正；来不及或不在场的候选会在对话沉默超过设定间隔（默认 6 小时）后的自动整理里由模型自动固化；早安时再调用 memory_demote_stale 把过期未选中的候选降权。`)
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `初筛没做成：${e.message}` }
      }
    },
  }

  const promoteTool = {
    name: 'memory_promote',
    description: '转正一张 candidate 候选进长期库——定 weight(1-5)、tone、主题、线索，新建锚点卡 anchors/<id>.md 或知识条目 knowledge/entries/<id>.md（kind=anchor|knowledge|both，默认 anchor）；只新建不覆盖，候选追加 promoted 快照并写巩固日志。AI 可直接调用它完成收工/复核转正，不必等用户逐张确认，用户只负责纠正。转正时请由 AI 自己判断归属并尽量传 bucket（companion 陪伴／work 工作／shared 共享）与 bucketReason；只有确属授权共享类别才传 shared 并给 shareCategory，未授权会回退本地规则。',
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
        bucket: { type: 'string', enum: ['companion', 'work', 'shared'], description: '可选：AI 建议的归属（陪伴/工作/共享）；不填由本地规则自动判定。' },
        shareCategory: { type: 'string', description: `可选：bucket=shared 时的授权共享类别 id：${SHARED_CATEGORY_IDS.join(' / ')}；类别未授权时不会自动共享。` },
        bucketReason: { type: 'string', description: '可选：归属判定的一句话理由。' },
      },
      required: ['candidateId', 'weight'],
    },
    output: OUTPUT,
    async execute(args, exec) {
      try {
        let originMode
        try {
          const ids = sessionIdsOf(exec && exec.agent ? exec.agent : null)
          const bound = ids.sessionId ? getSessionMode(cfg.root, ids.sessionId) : null
          originMode = bound && bound.mode ? bound.mode : undefined
        } catch { originMode = undefined }
        const r = promoteCandidate(cfg.root, {
          ...args,
          originMode,
          aiBucket: args.bucket,
          aiSharedCategory: args.shareCategory,
          aiReason: args.bucketReason,
        })
        const lines = r.cards.map((c) => `- ${c.kind === 'anchor' ? '锚点卡' : '知识条目'}：${c.id} → ${cfg.root}\\${c.rel.replaceAll('/', '\\')}`)
        lines.push(`候选 ${r.candidateId} 已转为 promoted（weight ${r.candidate.weight}，tone ${r.candidate.tone || '无'}，主题 ${r.candidate.topic || '未定'}）。`)
        lines.push(`已写巩固日志 promote ${r.logs.length} 条。`)
        for (const a of r.attributions || []) {
          const label = { companion: '陪伴卡', work: '工作卡', shared: '共享卡' }[a.verdict?.bucket] || a.verdict?.bucket || '未分类'
          if (a.assigned) lines.push(`自动归属：${a.cardId} → ${label}${a.row?.classification?.category ? `（${a.row.classification.draftNote || a.row.classification.category}）` : ''}；理由：${a.verdict?.reason || '本地自动规则'}`)
          else if (a.skipped === 'already_assigned') lines.push(`归属保持：${a.cardId} 已有生效归属，不覆盖`)
          else lines.push(`归属未写：${a.cardId}（${a.skipped || '未知原因'}）`)
        }
        if (r.attributionError) lines.push(`注意：自动归属失败（卡片与日志已写好）：${r.attributionError}`)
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
    description: '前置召回（回话前/主动说话前调用）：按当前配置的召回引擎取 top-k 张长期卡片全文（默认 recallTopK）——本地向量模式先按语义相似度粗筛并设最低相似度门槛，再用标题/线索字面聚焦与当前状态的更正时效轻量重排；关键词模式按线索命中、相关度门槛、冷却、豁免/同主题配额和综合分排序。同时一并带出挂念账里 open 的挂念（醒来/收工先翻）。只把被展示的卡记 shown，不记 used；不改卡片原文。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '当前这句话、话题或图片的文字描述，用来抽线索；可只传这个。' },
        context: { type: 'string', description: '可选：问题里有“它/这个/那件事/继续/刚才”等指代或承接时，把前文最近 1–3 句原话贴在这里（每句一行），会和当前问题一起参与向量召回；自动召回已会自动带最近几句真人消息，主动调用且指代不清时手动补这一段。' },
        clues: { type: 'string', description: '可选：直接给的线索词（逗号分隔），会优先用。' },
        topK: { type: 'integer', description: '最多取几张卡片全文，默认取配置 recallTopK，上限 20。' },
        conversationId: { type: 'string', description: '可选：当前对话/会话 id；只用于把这次主动召回和之后的 memory_mark_used 在影子日志里对上，不影响召回结果。' },
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      try {
        const now = new Date()
        const ids = sessionIdsOf(exec && exec.agent ? exec.agent : null)
        let mode = null
        if (ids.sessionId) {
          mode = ensureSessionMode(cfg.root, ids.sessionId, { parentSessionId: ids.parentSessionId || null, source: 'tool:recall', at: now }).mode
        } else if (args.conversationId) {
          const existing = getSessionMode(cfg.root, args.conversationId)
          mode = existing ? existing.mode : null
        }
        const r = await recallSmart(cfg.root, { text: args.text || '', context: args.context, clues: args.clues, topK: args.topK, cfg, expandTasks: true, diagnostics: true, mode })
        try {
          const q = [args.text || '', args.context ? `[上下文] ${args.context}` : ''].filter(Boolean).join('\n')
          recordRecallShadow(cfg.root, { source: 'manual', agentId: args.conversationId || ids.sessionId || null, query: q, r, now, mode: r.mode || mode })
        } catch { /* 影子失败不影响召回输出 */ }
        try {
          const eq = args.text ? (args.context ? buildRecallQuery(args.text, args.context) : args.text) : ''
          recordEvidenceShadow(cfg.root, { source: 'manual', agentId: args.conversationId || ids.sessionId || null, query: eq, r, now, mode: r.mode || mode })
        } catch { /* REF-1 影子失败不影响召回输出 */ }
        const engineNote = r.engine === 'vector'
          ? ` ｜ 引擎：本地向量语义${r.vector && Number.isFinite(r.vector.encodeMs) ? `（编码 ${r.vector.encodeMs}ms）` : ''}`
          : r.engine === 'keyword-fallback' ? ' ｜ 引擎：关键词（向量失败已回退）' : ''
        const head = `召回线索：${r.clues.length ? r.clues.join('、') : '（无）'}${r.mode ? ` ｜ 模式：${modeLabel(r.mode)}` : ''} ｜ 命中 ${r.matchedCount} / 长期卡 ${r.activeCount} 张 ｜ 取前 ${r.top.length} 张（最多 ${r.topK}）${engineNote}`
        const lines = [head]
        if (r.pendingOpenTotal > 0) {
          lines.push(`挂念账 open ${r.pendingOpenTotal} 条（醒来/收工先翻，目的别丢）：`)
          for (const p of r.pendingOpen) {
            const bits = [p.id, shortTitle(p.title), p.stateLabel || '', `起于 ${p.openedAt}`]
            if (p.intentState === 'ready' && !p.reminderDue && p.reminded) bits.push('已提过，等回应，不重复催')
            if (p.remindAt) bits.push(`时点 ${p.remindAt}`)
            if (p.evidence) bits.push(`依据 ${shortTitle(p.evidence, 40)}`)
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
          if (c.modeBucket) bits.push(`归属${c.modeBucket === 'companion' ? '陪伴' : c.modeBucket === 'work' ? '工作' : '共享'}`)
          if (c.styleStatus === 'applied') bits.push('已用当前模式文风')
          if (c.styleFallback) bits.push('原文兜底')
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
    description: '用到记账（第二权重）：只有真正把某张长期卡片写进回答或决定时才调用，used +1；同一对话同一张卡只算一次（靠 conversationId 去重），光被召回不算用上。一张用 cardId；一次确实用上多张时可用 cardIds 批量记（最多 20 张）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cardId: { type: 'string', description: '单张被用上的卡片 id（锚点卡或知识条目）；批量请用 cardIds。' },
        cardIds: { type: 'array', items: { type: 'string' }, description: '一次真正用上的多张卡 id（最多 20 张）；与 cardId 可同传，会自动去重。' },
        conversationId: { type: 'string', description: '当前对话/会话 id，用于同对话同卡只算一次，必填。' },
      },
      required: ['conversationId'],
    },
    output: OUTPUT,
    async execute(args, exec) {
      try {
        const sessionIds = sessionIdsOf(exec && exec.agent ? exec.agent : null)
        let mode = null
        if (sessionIds.sessionId) {
          mode = ensureSessionMode(cfg.root, sessionIds.sessionId, { parentSessionId: sessionIds.parentSessionId || null, source: 'tool:mark-used', at: new Date() }).mode
        } else if (args.conversationId) {
          const existing = getSessionMode(cfg.root, args.conversationId)
          mode = existing ? existing.mode : null
        }
        const ids = [...new Set([
          ...(Array.isArray(args.cardIds) ? args.cardIds : []),
          ...(args.cardId ? [args.cardId] : []),
        ].map((x) => String(x || '').trim()).filter(Boolean))]
        if (!ids.length) return { text: '用到没记上：cardId 或 cardIds 至少填一个。' }
        if (ids.length > 20) return { text: '用到没记上：一次最多记 20 张，分两次来吧。' }
        // MODE-2 硬隔离：陪伴模式不允许给工作卡/未分类卡记用上（既不读正文，也不通过记账确认它存在）。
        if (mode) {
          const mctx = readModeContext(cfg.root, mode)
          const blocked = ids.filter((id) => !modeAllowsCard(mctx, id))
          if (blocked.length) return { text: `用到没记上：这些卡在当前${modeLabel(mode)}读不到：${blocked.join('、')}` }
        }
        if (ids.length === 1) {
          const r = markUsed(cfg.root, { cardId: ids[0], conversationId: args.conversationId, mode }, cfg)
          if (r.already) {
            return { text: `这张卡（${r.cardId}）在当前对话已记过一次用上，不重复 +1；当前 used=${r.entry.used}，第二权重 +${r.second.toFixed(2)}。` }
          }
          try { recordUseShadow(cfg.root, { cardId: r.cardId, conversationId: r.conversationId, mode: r.mode || mode }) } catch { /* 影子失败不影响记账 */ }
          return { text: `已记用上：${r.cardId}｜used=${r.entry.used}｜第二权重 +${r.second.toFixed(2)}｜对话 ${r.conversationId}${r.mode ? `｜模式 ${modeLabel(r.mode)}` : ''}` }
        }
        const r = markUsedMany(cfg.root, { cardIds: ids, conversationId: args.conversationId, mode }, cfg)
        for (const x of r.results) {
          if (x.already) continue
          try { recordUseShadow(cfg.root, { cardId: x.cardId, conversationId: r.conversationId, mode: r.mode || mode }) } catch { /* 影子失败不影响记账 */ }
        }
        const lines = r.results.map((x) => x.already
          ? `- ${x.cardId}：本对话已记过，不重复 +1（当前 used=${x.entry.used}，第二权重 +${x.second.toFixed(2)}）`
          : `- ${x.cardId}：已记用上（used=${x.entry.used}，第二权重 +${x.second.toFixed(2)}）`)
        return { text: `用到记账 ${r.results.length} 张｜对话 ${r.conversationId}\n` + lines.join('\n') }
      } catch (e) {
        return { text: `用到没记上：${e.message}` }
      }
    },
  }

  const pendingAddTool = {
    name: 'memory_pending_add',
    description: '记一条挂念（open）：当时没说完、想跟进、该问的事，带来源事件号与线索，有始有终；只追加不改旧记录，只写新库。可选给 PM-1 薄版计划：remindAt（到点才可提）/ expireAt（过期自动作废）/ intentState（waiting 等待中 / needs_info 需补信息 / ready 可提）/ repeat（once/daily/weekly）/ evidence（凭什么提的指针）。没给时点的挂念默认等待中，不自动算可提。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '挂念的事，一句话标题，必填。' },
        sourceEventId: { type: 'string', description: '来源事件号（从哪句话/哪件事起念），必填。' },
        body: { type: 'string', description: '补充说明，可不填。' },
        clues: { type: 'string', description: '线索词，逗号分隔，最多 4 个。' },
        remindAt: { type: 'string', description: '可选：最早可提的时间（ISO，如 2026-12-31T20:00:00+08:00）；到点前算等待中。' },
        expireAt: { type: 'string', description: '可选：过期时间（ISO）；过了就自动不列进 open/自动召回，等同作废待清理。' },
        intentState: { type: 'string', enum: ['waiting', 'needs_info', 'ready'], description: '可选：未提前的计划状态；默认省略。' },
        repeat: { type: 'string', enum: ['once', 'daily', 'weekly'], description: '可选：一次性（默认）/每天/每周；daily/weekly 需同时给 remindAt。' },
        evidence: { type: 'string', description: '可选：依据（证据指针/说明），凭什么提或凭什么等。' },
      },
      required: ['title', 'sourceEventId'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = addPending(cfg.root, {
          title: args.title, sourceEventId: args.sourceEventId, body: args.body, clues: args.clues,
          remindAt: args.remindAt, expireAt: args.expireAt, intentState: args.intentState,
          repeat: args.repeat, evidence: args.evidence,
        })
        const clueText = r.record.clues && r.record.clues.length ? `，线索 ${r.record.clues.join('、')}` : ''
        const stateLabel = PENDING_STATE_LABEL[r.state] || r.state
        const plan = []
        if (r.record.remindAt) plan.push(`时点 ${r.record.remindAt}`)
        if (r.record.expireAt) plan.push(`到期 ${r.record.expireAt}`)
        if (r.record.repeat) plan.push(`重复 ${r.record.repeat}`)
        return { text: `已记挂念：${r.id}\n${r.record.title}（open${clueText}）\n状态：${stateLabel}${plan.length ? '｜' + plan.join('｜') : ''}\n来源事件：${r.record.sourceEventId}\n文件：${cfg.root}\\${r.file.replaceAll('/', '\\')}` }
      } catch (e) {
        return { text: `挂念没记上：${e.message}` }
      }
    },
  }

  const pendingListTool = {
    name: 'memory_pending_list',
    description: '查看挂念账（默认只看 open，按起念时间倒序；已过 expireAt 的不算 open）；每条带派生状态：等待中/需补信息/可提/已了结/已作废，以及时点、依据、提醒次数、结果证据；可按 state 筛。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', description: 'open / closed / all，默认 open。' },
        state: { type: 'string', enum: ['waiting', 'needs_info', 'ready', 'done', 'void'], description: '可选：按派生状态筛（等待中/需补信息/可提/已了结/已作废）。' },
        limit: { type: 'integer', description: '最多列几条，默认 20，上限 100。' },
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      try {
        const now = new Date()
        const rows = listPending(cfg.root, { status: args.status || 'open', state: args.state, limit: args.limit ?? 20, now })
        if (rows.length === 0) return { text: `挂念账（${args.status || 'open'}）是空的。` }
        let mode = null
        try {
          const ids = sessionIdsOf(exec && exec.agent ? exec.agent : null)
          if (ids.sessionId) mode = ensureSessionMode(cfg.root, ids.sessionId, { parentSessionId: ids.parentSessionId || null, source: 'tool:pending-list', at: now }).mode
        } catch { mode = null }
        let folded = null
        if (mode) { try { folded = foldNoteStyleRows(readNoteStyleRows(cfg.root)) } catch { folded = null } }
        const lines = rows.map((p) => {
          const base = pendingView(p, now)
          const v = folded ? decoratePendingNote(cfg.root, base, mode, folded) : base
          const bits = [`[${p.status}] ${p.id}`, shortTitle(v.title), v.stateLabel, `起于 ${p.openedAt}`]
          if (v.style && v.style.anyApplied) bits.push(`用${modeLabel(mode)}文风稿`)
          if (v.remindAt) bits.push(`时点 ${v.remindAt}`)
          if (v.expireAt) bits.push(`到期 ${v.expireAt}`)
          if (v.repeat && v.repeat !== 'once') bits.push(`重复 ${v.repeat === 'daily' ? '每天' : '每周'}`)
          if (v.evidence) bits.push(`依据：${shortTitle(v.evidence, 50)}`)
          if (v.clues && v.clues.length) bits.push(`线索 ${v.clues.join('、')}`)
          if (v.remindedAt) bits.push(`提醒 ${v.remindCount || 0} 次，最近 ${v.remindedAt}`)
          if (p.status === 'open' && v.intentState === 'ready' && !v.reminderDue && v.reminded) bits.push('等回应，不重复催')
          if (p.status === 'closed') {
            bits.push(`结果：${shortTitle(v.result || '', 60)}`)
            if (v.resultEvidence) bits.push(`结果证据：${shortTitle(v.resultEvidence, 50)}`)
          }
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
    description: '挂念回写（有始有终）：把一条 open 挂念追加 closed 快照并写结果摘要（intentState=done 已了结）；默认同时沉淀一张候选卡（等收工/早安巩固复核转正），remember=false 可只了结不沉淀；可选 resultEvidence 记结果证据。已提醒与已了结分开。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '要了结的挂念 id，必填。' },
        result: { type: 'string', description: '行动后的结果摘要，必填。' },
        resultEvidence: { type: 'string', description: '可选：结果证据（谁说的/哪张卡/截图或链接等指针）。' },
        remember: { type: 'boolean', description: '是否同时沉淀一张候选卡，默认 true。' },
      },
      required: ['id', 'result'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = closePending(cfg.root, { id: args.id, result: args.result, resultEvidence: args.resultEvidence, remember: args.remember })
        const lines = [
          `已了结挂念：${r.record.id}｜${r.record.title}`,
          `结果：${r.record.result}`,
        ]
        if (r.candidateId) lines.push(`已沉淀候选卡：${r.candidateId}（等收工/早安巩固复核转正）`)
        else lines.push('未沉淀候选卡（remember=false）。')
        if (r.record.resultEvidence) lines.push(`结果证据：${r.record.resultEvidence}`)
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `挂念没回写成：${e.message}` }
      }
    },
  }

  const pendingUpdateTool = {
    name: 'memory_pending_update',
    description: '更新一条 open 挂念的 PM-1 薄版计划（不改标题/线索）：intentState（waiting 等待中 / needs_info 需补信息 / ready 可提，传空字符串清掉）、remindAt（最早可提时点）、expireAt（过期自动作废）、repeat（once/daily/weekly）、evidence（依据指针）、rearm=true（重新到期一次性挂念，清掉上次 remindedAt）。追加快照不改旧快照。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '挂念 id，必填。' },
        intentState: { type: 'string', description: 'waiting / needs_info / ready；空字符串清掉（回到按 remindAt 判断）。' },
        remindAt: { type: 'string', description: 'ISO 时间；空字符串清除。' },
        expireAt: { type: 'string', description: 'ISO 时间；空字符串清除。' },
        repeat: { type: 'string', description: 'once / daily / weekly；空字符串或 once 清除重复（变回一次性）。' },
        evidence: { type: 'string', description: '依据说明/证据指针；空字符串清除。' },
        rearm: { type: 'boolean', description: 'true 时清掉上次 remindedAt，让一次性挂念可重新到期。' },
      },
      required: ['id'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const now = new Date()
        const r = updatePending(cfg.root, {
          id: args.id, intentState: args.intentState, remindAt: args.remindAt, expireAt: args.expireAt,
          repeat: args.repeat, evidence: args.evidence, rearm: args.rearm,
        }, { now })
        const v = pendingView(r.record, now)
        const bits = [`状态：${v.stateLabel}`, `时点 ${v.remindAt || '（未设）'}`, `到期 ${v.expireAt || '（未设）'}`]
        if (v.repeat !== 'once') bits.push(`重复 ${v.repeat === 'daily' ? '每天' : '每周'}`)
        if (v.evidence) bits.push(`依据：${shortTitle(v.evidence, 80)}`)
        if (v.intentState === 'ready') bits.push(v.reminderDue ? '可以提' : '已提过，不重复催')
        return { text: `已更新挂念：${r.id}｜${r.record.title}\n${bits.join('｜')}` }
      } catch (e) {
        return { text: `挂念没更新成：${e.message}` }
      }
    },
  }

  const pendingRemindTool = {
    name: 'memory_pending_remind',
    description: '记录一次提醒真的发出（提醒 ≠ 了结）：只有状态是“可提”且本次还没提过时才能记；once 提过后不再重复催；daily/weekly 会把 remindAt 推进到下一次。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: '挂念 id，必填。' } },
      required: ['id'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const now = new Date()
        const r = markPendingReminded(cfg.root, { id: args.id }, { now })
        const v = pendingView(r.record, now)
        const lines = [`已记提醒发出：${r.id}｜${r.record.title}`, `第 ${r.record.remindCount} 次提醒｜${r.record.remindedAt}｜仍是 open，${v.stateLabel}`]
        if (r.nextDueAt && v.repeat !== 'once') lines.push(`下一次时点：${r.nextDueAt}`)
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `提醒没记上：${e.message}` }
      }
    },
  }

  const pendingVoidTool = {
    name: 'memory_pending_void',
    description: '作废一条 open 挂念（不再跟了/过期清理）：写 closed 快照并标“已作废”，必须给原因；不沉淀候选，不算已了结。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '挂念 id，必填。' },
        reason: { type: 'string', description: '为什么作废，必填。' },
      },
      required: ['id', 'reason'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        const r = voidPending(cfg.root, { id: args.id, reason: args.reason })
        return { text: `已作废挂念：${r.id}｜${r.record.title}\n原因：${r.record.voidReason}` }
      } catch (e) {
        return { text: `挂念没作废成：${e.message}` }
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
    async execute(args, exec) {
      try {
        const sessionIds = sessionIdsOf(exec && exec.agent ? exec.agent : null)
        const mode = sessionIds.sessionId
          ? ensureSessionMode(cfg.root, sessionIds.sessionId, { parentSessionId: sessionIds.parentSessionId || null, source: 'tool:weights', at: new Date() }).mode
          : null
        const r = buildWeightLedger(cfg.root, { cfg })
        const mctx = readModeContext(cfg.root, mode)
        const allCards = r.doc.cards
        const cards = mctx.enabled ? allCards.filter((c) => modeAllowsCard(mctx, c.id)) : allCards
        const s = {
          active: cards.length,
          exempt: cards.filter((c) => c.exempt).length,
          sinking: cards.filter((c) => c.sinking).length,
        }
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 100) : 20
        const rows = cards.slice(0, limit)
        const modeNote = mctx.enabled ? ` ｜ 模式：${modeLabel(mctx.mode)}（只列当前模式可读的卡）` : ''
        const lines = [`权重账本：长期卡 ${s.active} 张｜豁免 ${s.exempt}｜沉底 ${s.sinking}${modeNote}`]
        if (rows.length === 0) {
          lines.push(mctx.enabled ? '当前模式下可读的长期卡还是空的。' : '长期卡库还是空的：先转正几张卡再来看账本。')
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
        if (cards.length > rows.length) {
          lines.push(`…还有 ${cards.length - rows.length} 条${mctx.enabled ? '（提高 limit 查看当前模式的其余卡）' : `，账本全文在 ${cfg.root}\\usage\\weights.json`}`)
        }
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
    async execute(args, exec) {
      try {
        const sessionIds = sessionIdsOf(exec && exec.agent ? exec.agent : null)
        const mode = sessionIds.sessionId
          ? ensureSessionMode(cfg.root, sessionIds.sessionId, { parentSessionId: sessionIds.parentSessionId || null, source: 'tool:exempt-list', at: new Date() }).mode
          : null
        const r = listExemptions(cfg.root)
        const mctx = readModeContext(cfg.root, mode)
        const rows = mctx.enabled ? r.rows.filter((c) => modeAllowsCard(mctx, c.id)) : r.rows
        if (rows.length === 0) return { text: mctx.enabled ? `当前${modeLabel(mctx.mode)}下豁免名单是空的。` : '豁免名单目前是空的。' }
        const lines = rows.map((c) => `- [${reasonLabel(c.reason)}] ${c.kind === 'anchor' ? '锚点' : '知识'} ${c.id}｜${shortTitle(c.title)}｜w${c.weight}${c.topic ? `｜主题 ${c.topic}` : ''}`)
        return { text: `豁免名单 ${rows.length} 张（不参与衰减，守住的记忆）${mctx.enabled ? `｜当前${modeLabel(mctx.mode)}可读` : ''}：\n` + lines.join('\n') }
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
    description: '配置与面板（Step 7.2 / Step 8 / Step 9）：查看/调整记忆核心阈值与开关，覆盖项写到新库 config.json 并立即对后续工具生效；数据根 root 只读不改。可调项：recallTopK / recallClueLimit / recallMinRelevance / recallExemptQuota / recallTopicQuota / recallCooldownMinutes / useBonus / useCap / decayDays / decayStep / decayCap / demoteDays / autoIndex / autoBackupOnStart / recallHook / autoOrganize / autoRecall / eveningHour / reviewGapHours / recallEngine（keyword 或 vector）。action=get（看全部）/ set（改一项，传 key 与 value）/ reset（清空覆盖恢复初始配置）。',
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

  const shadowTool = {
    name: 'memory_activation_shadow',
    description: '看记忆激活影子日志（ACT-1，只读、只追加）：近 N 天召回候选→注入上下文→用到记账的统计，以及最近用到卡属于「注入过才用上 / 进过候选但没排进注入 / 没召回」。不改召回排序、不改卡片原文和权重；没记账不等于没用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        days: { type: 'integer', description: '看最近几天，默认 7，范围 1–365。' },
      },
    },
    output: OUTPUT,
    async execute(args = {}) {
      try {
        return { text: formatShadowReport(cfg.root, { days: args.days || 7, now: new Date() }) }
      } catch (e) {
        return { text: '影子日志没读成：' + e.message }
      }
    },
  }

  const visualCardTool = {
    name: 'memory_visual_card',
    description: 'MM-1 画面记忆手工小试点（只存派生画面卡，不复制原图、不自动进召回、不改卡片权重）：卡片含场景摘要、氛围/人物/关键词标签、原图绝对路径与校验码；召回靠场景/情绪/人物入口。action=add（登记一张真实原图派生的画面卡，需 title/scene/originalPath，可给 capturedAt/moodTags/subjects/keywords/relatedCardIds/relatedConversation/validUntil/id）、search（按场景/情绪提问，返回对应卡与原图指针；没找到就明说没有，不编造）、list（列有效卡）、remove（删派生卡，不删原图）。原图不存在或校验不符时该卡自动失效清理；不要凭图未经确认推断敏感事实。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['add', 'search', 'list', 'remove'], description: '默认 list。' },
        id: { type: 'string', description: 'add 时可选；不给自动生成。' },
        title: { type: 'string', description: 'add：画面卡短标题' },
        originalPath: { type: 'string', description: 'add：原图绝对路径（只读校验，不复制）' },
        scene: { type: 'string', description: 'add：2–3 句客观场景摘要' },
        photographer: { type: 'string', description: 'add：谁拍的，默认用户' },
        capturedAt: { type: 'string', description: 'add：拍摄时间 ISO（可空）' },
        receivedAt: { type: 'string', description: 'add：收到时间 ISO（默认现在）' },
        moodTags: { type: 'string', description: 'add：氛围标签，逗号分隔' },
        subjects: { type: 'string', description: 'add：画面里的人和物，逗号分隔' },
        keywords: { type: 'string', description: 'add：场景/情绪召回关键词，逗号分隔' },
        relatedCardIds: { type: 'string', description: 'add：关联长期卡 id，逗号分隔' },
        relatedConversation: { type: 'string', description: 'add：关联对话/事件指针' },
        validUntil: { type: 'string', description: 'add：有效期 ISO（可空）' },
        query: { type: 'string', description: 'search：场景/情绪/人物提问' },
        topK: { type: 'integer', description: 'search：最多几张卡，默认 3' },
      },
    },
    output: OUTPUT,
    async execute(args = {}) {
      try {
        const action = args.action || 'list'
        if (action === 'add') {
          const c = addVisualCard(cfg.root, args)
          return { text: `画面卡已收好（派生摘要，原图没复制）：${c.id}｜${c.title}\n原图：${c.originalPath}\nSHA256：${c.originalSha256}\n可用 memory_visual_card search 试着找它。` }
        }
        if (action === 'search') {
          const r = searchVisualCards(cfg.root, args.query || '', { topK: args.topK || 3 })
          const note = r.pruned ? `\n（原图丢失或已变的 ${r.pruned} 张派生卡已清理）` : ''
          if (!r.hits.length) return { text: `画面卡里没找到对得上的卡，不编图；也没拿别的相似图凑数。${note}` }
          return { text: `找到 ${r.hits.length} 张画面卡（派生摘要，点原图路径看原图）：\n${r.hits.map(formatVisualHit).join('\n\n')}${note}` }
        }
        if (action === 'list') {
          const r = listVisualCards(cfg.root)
          const note = `${r.pruned ? `；清理原图失效 ${r.pruned} 张` : ''}${r.expired ? `；过期未列 ${r.expired} 张` : ''}`
          if (!r.cards.length) return { text: `画面卡里还没有有效卡片${note}。` }
          return { text: `画面卡 ${r.cards.length} 张${note}：\n${r.cards.map((c) => `${c.id}｜${c.title}｜${c.originalPath}`).join('\n')}` }
        }
        if (action === 'remove') {
          const r = removeVisualCard(cfg.root, args.id || '')
          return { text: `已删派生画面卡 ${r.removed}；原图没动。` }
        }
        throw new Error('action 只能是 add / search / list / remove')
      } catch (e) { return { text: '画面卡没办成：' + e.message } }
    },
  }

  const recentStateTool = {
    name: 'memory_recent_state',
    description: 'WM-1 近期状态层（只作语境提示，不是事实依据）：3–8 行写「最近的你」——近况 / 有效计划 / 要紧挂念；每条带来源指针（sourceEventId 或 cardId 或 pendingId 至少一个）、sourceType（stated=用户亲口说的；inferred=我猜的·待确认，推断不能写成事实）和有效期 validUntil。过期或不冒用现在。action=read（默认，看当前有效条目）/ write（追加一份整份快照，需 items、reason；旧快照不删）/ rollback（提供 snapshotId，把旧快照内容作为新快照追加）/ history（看最近快照）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['read', 'write', 'rollback', 'history'], description: '默认 read。' },
        items: {
          type: 'array',
          description: 'write 时的 3–8 行近期状态',
          items: {
            type: 'object',
            properties: {
              slot: { type: 'string', enum: ['recent', 'plans', 'pending'], description: '近况 / 有效计划 / 要紧挂念' },
              text: { type: 'string', description: '一句话，不超过 80 字' },
              sourceType: { type: 'string', enum: ['stated', 'inferred'], description: '用户说的 / 我猜的·待确认' },
              sourceEventId: { type: 'string', description: '来源事件号（可空，但三种来源至少一个）' },
              cardId: { type: 'string', description: '来源长期卡 id（写入时校验 active 卡存在）' },
              pendingId: { type: 'string', description: '来源挂念 id（写入时校验存在）' },
              validFrom: { type: 'string', description: '生效时间 ISO；不填默认现在' },
              validUntil: { type: 'string', description: '有效期到何时 ISO（必填）' },
            },
            required: ['slot', 'text', 'sourceType', 'validUntil'],
          },
        },
        reason: { type: 'string', description: '为什么更新/回退（留痕）' },
        author: { type: 'string', description: '写入者，默认助手' },
        snapshotId: { type: 'string', description: 'rollback 时要回到的快照 id' },
        includeExpired: { type: 'boolean', description: 'read 时是否也列出过期/未生效条目（默认 false）' },
        limit: { type: 'integer', description: 'history 最多几条，默认 10' },
      },
    },
    output: OUTPUT,
    async execute(args = {}) {
      try {
        const action = args.action || 'read'
        const now = new Date()
        if (action === 'read') return { text: formatRecentStateReport(cfg.root, { now, includeExpired: args.includeExpired === true }) }
        if (action === 'history') return { text: formatRecentStateHistory(cfg.root, { limit: args.limit || 10 }) }
        if (action === 'write') {
          const w = writeRecentState(cfg.root, { items: args.items, reason: args.reason || '', author: args.author || '助手', now })
          return { text: `已写入近期状态快照 ${w.snapshotId}（${w.snapshot.items.length} 行，当前有效 ${w.activeCount} 行；只追加，旧快照保留）\n` + formatRecentStateReport(cfg.root, { now }) }
        }
        if (action === 'rollback') {
          const r = rollbackRecentState(cfg.root, { snapshotId: args.snapshotId, reason: args.reason || '', author: args.author || '助手', now })
          return { text: `已追加回退快照 ${r.snapshotId}（内容回到 ${r.restoredFrom}；旧快照都还在）\n` + formatRecentStateReport(cfg.root, { now }) }
        }
        throw new Error('action 只能是 read / write / rollback / history')
      } catch (e) {
        return { text: '近期状态没办成：' + e.message }
      }
    },
  }

  const getPluginService = (name) => {
    try { return typeof ctx.get === 'function' ? ctx.get(name) : undefined }
    catch { return undefined }
  }
  const resolveAutoSelection = () => {
    try {
      const sel = getPluginService('agentDefaultModel')?.currentSelection?.()
      if (sel && sel.provider && sel.model) return sel
    } catch { /* 继续找主会话模型 */ }
    try {
      const agentsSvc = getPluginService('agents')
      const list = agentsSvc && typeof agentsSvc.list === 'function' ? agentsSvc.list() : []
      const mains = list.filter((a) => a && a.session?.header?.origin !== 'subagent')
      const a = mains.find((x) => !x.status || x.status === 'idle') || mains[0]
      const cur = a?.model?.current?.()
      if (cur && cur.provider && cur.model) return { provider: cur.provider, model: cur.model }
    } catch { /* 无模型路由 */ }
    return null
  }

  const modeAutoTool = {
    name: 'memory_mode_auto',
    description: '双模式自动归属与授权共享：查看自动归属状态/挂念挂账与自动固化状态（status）；给所有未分类卡自动补归属（assign_missing）；用户纠正某张卡的归属（reclassify，追加新行不改旧行，自动程序之后不再覆盖）；查看或调整自动策略（set_policy：authorizedSharedCategories 授权共享类别、autoAssign、autoShareAuthorized、autoConsolidate、maxPromotePerRun）。自动固化只在对话沉默超过 reviewGapHours（默认 6 小时）的间隔自动整理时运行，不会一有新候选就转正。共享类别：identity_relationship（身份与关系原则）、promises_agreements（长期约定与承诺）、cross_mode_preferences（跨模式偏好与雷点）、shared_moments（重要共同经历）。用户明确授权改类别时才改。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'assign_missing', 'reclassify', 'set_policy'], description: '默认 status。' },
        cardId: { type: 'string', description: 'reclassify 时的卡片 id。' },
        bucket: { type: 'string', enum: ['companion', 'work', 'shared'], description: 'reclassify 时的目标归属。' },
        shareCategory: { type: 'string', description: 'reclassify 为共享时的类别 id（可选）。' },
        reason: { type: 'string', description: 'reclassify 的纠正理由。' },
        authorizedSharedCategories: { type: 'array', items: { type: 'string' }, description: 'set_policy：用户授权可自动共享的类别 id 列表。' },
        autoAssign: { type: 'boolean', description: 'set_policy：是否自动归属新卡/补账。' },
        autoShareAuthorized: { type: 'boolean', description: 'set_policy：是否按授权类别自动共享。' },
        autoConsolidate: { type: 'boolean', description: 'set_policy：是否在 6 小时间隔自动整理时由模型自动固化候选。' },
        maxPromotePerRun: { type: 'integer', description: 'set_policy：每次自动固化最多转正几张（1-20）。' },
      },
    },
    output: OUTPUT,
    async execute(args = {}) {
      try {
        const action = args.action || 'status'
        if (action === 'status') {
          const policy = readAutoPolicy(cfg.root)
          const sum = attributionSummary(cfg.root)
          const st = loadAutoConsolidateState(cfg.root)
          const lines = [
            formatAutoPolicyReport(policy),
            `归属现状：在役卡 ${sum.totalCards} 张｜已归属 ${sum.assigned}（自动 ${sum.auto} / 人工确认 ${sum.confirmed}）｜未分类 ${sum.unclassified}｜陪伴 ${sum.bucketCounts.companion} / 工作 ${sum.bucketCounts.work} / 共享 ${sum.bucketCounts.shared}`,
            `自动固化最近运行：${st.lastRunAt || '（无）'}${st.lastSilenceRunAt ? `｜最近按沉默触发：${st.lastSilenceRunAt}` : ''}${st.lastError ? '｜最近错误：' + st.lastError : ''}`,
          ]
          return { text: lines.join('\n') }
        }
        if (action === 'assign_missing') {
          const r = autoAssignMissing(cfg.root)
          if (r.skipped) return { text: `自动补归属已关闭（${r.skipped}）。` }
          const lines = [`自动补归属完成：新归属 ${r.assigned} 张（批次 ${r.batchId}）。`]
          for (const it of r.results) {
            if (!it.assigned) { lines.push(`- ${it.cardId} 跳过：${it.skipped}`); continue }
            const label = { companion: '陪伴卡', work: '工作卡', shared: '共享卡' }[it.verdict.bucket] || it.verdict.bucket
            lines.push(`- ${it.cardId} → ${label}：${it.verdict.reason}`)
          }
          const s = r.report
          lines.push(`当前：在役 ${s.totalCards}｜已归属 ${s.assigned}（自动 ${s.auto} / 确认 ${s.confirmed}）｜未分类 ${s.unclassified}｜陪伴 ${s.bucketCounts.companion} / 工作 ${s.bucketCounts.work} / 共享 ${s.bucketCounts.shared}`)
          return { text: lines.join('\n') }
        }
        if (action === 'reclassify') {
          if (!args.cardId || !args.bucket) return { text: 'reclassify 需要 cardId 和 bucket。' }
          const r = reclassifyCardBucket(cfg.root, args.cardId, args.bucket, {
            reason: args.reason || '用户纠正归属', actor: 'user-correction', category: args.shareCategory || null,
          })
          if (!r.changed) return { text: `归属未变：${r.cardId} 已经是 ${r.bucket}。` }
          return { text: `归属已纠正：${r.cardId} → ${r.bucket}（新行 revision ${r.row.revision}，旧行保留；理由：${r.row.reason || '用户纠正'}）。` }
        }
        if (action === 'set_policy') {
          const patch = {}
          for (const k of ['authorizedSharedCategories', 'autoAssign', 'autoShareAuthorized', 'autoConsolidate', 'maxPromotePerRun']) {
            if (args[k] !== undefined) patch[k] = args[k]
          }
          if (Object.keys(patch).length === 0) return { text: 'set_policy 没有给出要修改的字段。' }
          const next = writeAutoPolicy(cfg.root, patch, { actor: 'user-authorized' })
          return { text: '自动策略已更新：\n' + formatAutoPolicyReport(next) }
        }
        return { text: `不认识的 action：${action}` }
      } catch (e) {
        return { text: `自动归属操作失败：${e.message}` }
      }
    },
  }

  const autoConsolidateTool = {
    name: 'memory_auto_consolidate',
    description: '立即跑一次短期记忆自动固化：插件用模型逐条判断候选是否转正（写长期卡并由 AI 自主判断归属），失败或保留的候选留待下次、不丢。平时只在对话沉默超过设定间隔（默认 6 小时）后的自动整理任务里运行，不会一有新候选就立即转正；AI 可在收工/复核时手动催一次（force 默认 true）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        force: { type: 'boolean', description: '是否忽略最小间隔立即运行，默认 true。' },
      },
    },
    output: OUTPUT,
    async execute(args = {}) {
      try {
        const llm = getPluginService('llm')
        if (!llm || typeof llm.stream !== 'function') return { text: '自动固化跳过：llm 服务不可用。' }
        const sel = resolveAutoSelection()
        if (!sel) return { text: '自动固化跳过：没有可用的模型路由（provider/model）。' }
        const r = await runAutoConsolidation(cfg.root, llm, {
          getSelection: () => sel, force: args.force !== false, now: new Date(),
        })
        if (r.skipped) return { text: `自动固化跳过（${r.skipped}）。` }
        const lines = [`自动固化完成（${sel.provider}/${sel.model}）：处理 ${r.processed || 0} 条｜转正 ${r.promoted.length} 张｜保留 ${r.kept.length} 张｜失败 ${r.errors.length} 条。`]
        for (const p of r.promoted) {
          const cards = (p.cards || []).map((c) => c.id).join(',')
          lines.push(`- 转正 ${p.candidateId} → ${cards || '（无卡）'}`)
          if (p.attributionError) lines.push(`  归属警告：${p.attributionError}`)
        }
        for (const k of r.kept) lines.push(`- 保留 ${k.candidateId}：${k.reason}`)
        for (const e of r.errors) lines.push(`- 失败 ${e.candidateId ? e.candidateId + '：' : ''}${e.error || e}`)
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `自动固化失败：${e.message}` }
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
    statusTool, guideTool, candidateTool, lessonTool, candidatesTool, emotionalPeakTool, journalTool, collectTool, collectListTool,
    eveningScreenTool, promoteTool, demoteTool, consolidationLogTool, recallTool, markUsedTool,
    pendingAddTool, pendingListTool, pendingCloseTool, pendingUpdateTool, pendingRemindTool, pendingVoidTool,
    weightsTool, exemptListTool, rebuildIndexTool, backupTool,
    configTool, shadowTool, recentStateTool, visualCardTool, heartTool,
    modeAutoTool, autoConsolidateTool,
  ]) {
    ctx.tools.register(tool)
  }

  // MODE-3：启动即给缺失归属的在役卡自动补账；自动固化只跟随“6 小时间隔自动整理”触发，不在这里另设定时器。
  try { autoAssignMissing(cfg.root, { now: new Date() }) } catch (e) {
    autoConsolidateLive.lastError = 'auto-assign: ' + (e && e.message ? e.message : String(e))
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

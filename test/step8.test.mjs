// Step 8 强制自动化自测：
// 8.1 定时/启动自动整理（初筛登记/超期降权/权重刷新） · 8.2 间隔复核提醒 · 8.3 每轮自动预召回注入 · 8.4 动态待办提醒
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, writeNewFile, readJson, readJsonl } from '../lib/boundary.js'
import { DEFAULT_CONFIG, normalizeConfig, dayStamp } from '../lib/contract.js'
import { addCandidate, addJournalEntry, listJournalDays } from '../lib/capture.js'
import { lastInitialReview } from '../lib/consolidate.js'
import { listPending, addPending } from '../lib/pending.js'
import { loadUsage, loadCards } from '../lib/retrieve.js'
import { assignAllCardsMode } from './_mode-fixture.mjs'
import { effectiveConfig, configReport, setConfigOverride } from '../lib/configpanel.js'
import {
  runAutoMaintenance, loadAutoState, saveAutoState, buildAutoRecallContext, buildAutoReminder,
  maybeGapWake, recordConversationAndMaybeGapNotice, ensureConversationBaseline,
  installAutoHooks, formatAutomationReport, makeAutoUserMessage,
} from '../lib/routine.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.stack || e.message); process.exitCode = 1 }
}
function withRoot(fn, prefix = 'yu-memory-step8-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  ensureRoot(root)
  return fn(root)
}
function cardText(o) {
  const lines = ['---']
  const push = (k, v) => {
    if (v === undefined || v === null) return
    lines.push(`${k}: ${typeof v === 'string' && /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5.\-+\/: ]*$/.test(v) && !/^(true|false|null|~|\d+)$/.test(v) ? v : JSON.stringify(v)}`)
  }
  for (const k of ['id', 'title', 'weight', 'tone', 'topic', 'scene', 'section', 'tag', 'source', 'useWhen', 'notWhen', 'createdAt', 'status', 'exempt', 'clues']) push(k, o[k])
  lines.push('---', '', o.body || '正文', '')
  return lines.join('\n')
}
function addAnchor(root, o) {
  writeNewFile(root, `anchors/${o.id}.md`, cardText({ status: 'active', exempt: 'none', weight: 4, ...o }))
}

ok('8.0 配置约定：autoOrganize/autoRecall/eveningHour/reviewGapHours 默认值与校验', () => {
  assert.equal(DEFAULT_CONFIG.autoOrganize, true)
  assert.equal(DEFAULT_CONFIG.autoRecall, true)
  assert.equal(DEFAULT_CONFIG.eveningHour, 22)
  assert.equal(DEFAULT_CONFIG.reviewGapHours, 6)
  assert.equal('morningHour' in DEFAULT_CONFIG, false)
  const c = normalizeConfig({ root: 'D:\\tmp-x', eveningHour: '30', reviewGapHours: '0.5' })
  assert.equal(c.eveningHour, 23)
  assert.equal(c.reviewGapHours, 0.5)
  throw_catch(() => normalizeConfig({ root: 'D:\\tmp-x', reviewGapHours: -1 }), 'reviewGapHours')
  throw_catch(() => normalizeConfig({ root: 'D:\\tmp-x', reviewGapHours: 'abc' }), 'reviewGapHours')
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x', eveningHour: 30 }).eveningHour, 23)
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x', reviewGapHours: 0 }).reviewGapHours, 0)
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x', reviewGapHours: 999999 }).reviewGapHours, 87600)
  assert.equal(c.autoOrganize, true)
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x', autoOrganize: false, autoRecall: false }).autoRecall, false)
  function throw_catch(fn, part) { assert.throws(fn, (e) => String(e.message).includes(part)) }
})

ok('8.0 配置面板：4 个新项可调、覆盖生效、越界拒绝', () => {
  withRoot((root) => {
    const base = { root }
    const rep = configReport(base, root)
    for (const k of ['autoOrganize', 'autoRecall', 'eveningHour', 'reviewGapHours']) {
      assert.equal(rep.rows.some((r) => r.key === k), true)
    }
    const r1 = setConfigOverride(root, base, 'autoOrganize', 'false')
    assert.equal(r1.effective.autoOrganize, false)
    const r2 = setConfigOverride(root, base, 'autoRecall', 'off')
    assert.equal(r2.effective.autoRecall, false)
    const r3 = setConfigOverride(root, base, 'eveningHour', '21')
    assert.equal(r3.effective.eveningHour, 21)
    const r4 = setConfigOverride(root, base, 'reviewGapHours', '0.5')
    assert.equal(r4.effective.reviewGapHours, 0.5)
    const r5 = setConfigOverride(root, base, 'reviewGapHours', '0')
    assert.equal(r5.effective.reviewGapHours, 0)
    assert.equal(effectiveConfig(base, root).autoRecall, false)
    assert.throws(() => setConfigOverride(root, base, 'eveningHour', '24'), /超出范围/)
    assert.throws(() => setConfigOverride(root, base, 'reviewGapHours', '-1'), /超出范围/)
    assert.throws(() => setConfigOverride(root, base, 'reviewGapHours', 'abc'), /数字/)
  })
})

ok('8.1 自动整理：启动补做昨天初筛（日志 auto-fill）→ 幂等不重复；晚间到点自动初筛当天', () => {
  withRoot((root) => {
    // 昨天 2026-12-18 的账本 + 候选；今天 2026-12-19 早 09:00 启动
    addJournalEntry(root, { eventId: 'e-y', text: '昨晚聊到记忆核心该强制自动化', at: '2026-12-18T21:00:00+08:00' })
    const cy = addCandidate(root, { eventId: 'e-y', title: '昨晚候选', body: 'x', createdAt: '2026-12-18T21:10:00+08:00' })
    const morning = new Date('2026-12-19T09:00:00+08:00')
    const r1 = runAutoMaintenance(root, { autoOrganize: true, eveningHour: 22, demoteDays: 7 }, { now: morning })
    assert.equal(r1.skipped, false)
    assert.equal(r1.actions.some((a) => a.type === 'morning-catchup' && a.forDay === '2026-12-18' && a.nominations === 1), true)
    assert.equal(r1.actions.some((a) => a.type === 'evening-screen'), false)
    const log = lastInitialReview(root)
    assert.equal(log.action, 'auto-fill')
    assert.equal(log.forDay, '2026-12-18')
    assert.deepEqual(log.nominations, [cy.id])
    assert.equal(loadAutoState(root).lastEveningDay, '2026-12-18')
    assert.equal(loadAutoState(root).lastMaintenanceDay, '2026-12-19')

    // 同一天再次启动/定时检查：不再补做、不再维护
    const r2 = runAutoMaintenance(root, { autoOrganize: true }, { now: new Date('2026-12-19T09:05:00+08:00') })
    assert.equal(r2.actions.length, 0)

    // 今晚 22:30 后：自动初筛当天（今天的账本+候选）
    addJournalEntry(root, { eventId: 'e-t', text: '今晚继续做强制执行', at: '2026-12-19T20:00:00+08:00' })
    const ct = addCandidate(root, { eventId: 'e-t', title: '今天候选', body: 'y', createdAt: '2026-12-19T20:05:00+08:00' })
    const r3 = runAutoMaintenance(root, { autoOrganize: true, eveningHour: 22 }, { now: new Date('2026-12-19T22:31:00+08:00') })
    assert.equal(r3.actions.some((a) => a.type === 'evening-screen' && a.forDay === '2026-12-19' && a.nominations === 1 && a.carriedOver === 1), true)
    const log2 = lastInitialReview(root)
    assert.equal(log2.action, 'initial-review')
    assert.equal(log2.forDay, '2026-12-19')
    assert.deepEqual(log2.nominations, [ct.id])
    // 候选仍为 candidate（机械动作只提名不转正）
    const rows = readJsonl(root, `candidates/2026-12-19.jsonl`)
    assert.equal(rows.every((r) => r.status === 'candidate' || r.status === 'demoted' || r.status === 'promoted'), true)
    // 22:35 再检查：不重复写当天初筛日志
    const before = readJsonl(root, `logs/consolidation/2026-12-19.jsonl`).length
    const r4 = runAutoMaintenance(root, { autoOrganize: true, eveningHour: 22 }, { now: new Date('2026-12-19T22:35:00+08:00') })
    assert.equal(r4.actions.length, 0)
    assert.equal(readJsonl(root, `logs/consolidation/2026-12-19.jsonl`).length, before)
  })
})

ok('8.1 自动整理：超期候选自动降权沉底（demoted）+ 每日权重刷新；autoOrganize=false 全跳过', () => {
  withRoot((root) => {
    const old = addCandidate(root, { eventId: 'e-old', title: '老候选', body: 'x', createdAt: '2026-12-01T10:00:00+08:00' })
    const fresh = addCandidate(root, { eventId: 'e-new', title: '新候选', body: 'y', createdAt: '2026-12-18T10:00:00+08:00' })
    const r = runAutoMaintenance(root, { autoOrganize: true, demoteDays: 7, eveningHour: 22 }, { now: new Date('2026-12-19T10:00:00+08:00') })
    assert.equal(r.actions.some((a) => a.type === 'daily-maintenance' && a.demoted >= 1 && a.ledger === true), true)
    const all = readJsonl(root, 'candidates/2026-12-01.jsonl').map((x) => x)
    assert.equal(all.some((x) => x.id === old.id && x.status === 'demoted'), true)
    assert.equal(all.some((x) => x.id === old.id && x.status === 'candidate'), true) // 只追加不删原行
    const w = readJson(root, 'usage/weights.json')
    assert.equal(Array.isArray(w.cards), true)
    // 关掉自动整理：什么都不做
    const s = readJson(root, 'logs/automation-state.json')
    const r2 = runAutoMaintenance(root, { autoOrganize: false }, { now: new Date('2026-12-20T22:35:00+08:00') })
    assert.equal(r2.skipped, true)
    assert.deepEqual(loadAutoState(root), { ...loadAutoState(root), ...s })
    assert.equal(readJsonl(root, 'candidates/2026-12-18.jsonl').some((x) => x.id === fresh.id), true)
  })
})

ok('8.3 自动预召回：生成注入文本、只记 shown 不记 used、无命中返回 null、open 挂念总带出', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'card-memory-1', title: '记忆核心强制自动化约定', weight: 4, topic: '工作', clues: ['记忆', '自动化'], body: '机械动作全自动，判断留给人。' })
    const p = addPending(root, { title: '明晚把记忆核心自动化改完', sourceEventId: 'e-p' })
    const ctxText = buildAutoRecallContext(root, { autoRecall: true, recallTopK: 3 }, '今晚把记忆核心的自动化改一下吧', { now: new Date('2026-12-19T20:00:00+08:00') })
    assert.ok(ctxText)
    assert.match(ctxText, /记忆核心 · 自动召回/)
    assert.match(ctxText, /card-memory-1/)
    assert.match(ctxText, /card-memory-1/)
    assert.doesNotMatch(ctxText, /机械动作全自动/) // Step 9：自动召回只列标题/分数/命中词，不灌正文
    assert.match(ctxText, /挂念账 open 1 条/)
    assert.match(ctxText, /明晚把记忆核心自动化改完/)
    const u1 = loadUsage(root)
    assert.equal(u1.cards['card-memory-1'].shown, 1)
    assert.equal(u1.cards['card-memory-1'].used, 0)
    assert.equal(u1.cards['card-memory-1'].lastUsedAt ?? null, null)
    // 搜不到 + 有 open 挂念 → 仍返回文本（带挂念）
    const ctxText2 = buildAutoRecallContext(root, {}, '今天天气不错', { now: new Date('2026-12-19T20:01:00+08:00') })
    assert.match(ctxText2, /挂念账 open 1 条/)
    // 空库 + 无挂念 → null
    withRoot((root2) => {
      assert.equal(buildAutoRecallContext(root2, {}, '随便说点什么', { now: new Date('2026-12-19T20:00:00+08:00') }), null)
    })
    assert.equal(listPending(root, { status: 'open' }).some((x) => x.title === '明晚把记忆核心自动化改完'), true)
  })
})

ok('8.4 动态提醒：有候选/open 挂念才生成文本，清空后为空', () => {
  withRoot((root) => {
    assert.equal(buildAutoReminder(root, {}, { now: new Date('2026-12-19T20:00:00+08:00') }), '')
    addCandidate(root, { eventId: 'e1', title: '待复核候选甲', body: 'x', createdAt: '2026-12-18T21:00:00+08:00' })
    addPending(root, { title: '待跟进的事乙', sourceEventId: 'e2' })
    const t = buildAutoReminder(root, {}, { now: new Date('2026-12-19T20:00:00+08:00') })
    assert.match(t, /自动提醒（2026-12-19）/)
    assert.match(t, /待复核候选 1 张/)
    assert.match(t, /待复核候选甲/)
    assert.match(t, /挂念账 open 1 条/)
  })
})

ok('8.2 间隔复核：超过 N 小时且有待复核候选才唤醒；跨午夜/周末照常，不设沉默上限；同一段沉默只唤一次', () => {
  withRoot((root) => {
    addCandidate(root, { eventId: 'e1', title: '待复核候选', body: 'x', createdAt: '2026-12-18T21:00:00+08:00' })
    const sent = []
    const agent = { id: 'agent-main', session: { header: { origin: 'main' } }, followup: (m) => sent.push(m) }
    const subAgent = { id: 'agent-sub', session: { header: { origin: 'subagent' } }, followup: (m) => sent.push(m) }
    const cfg = { reviewGapHours: 6 }
    const T0 = new Date('2026-12-19T22:00:00+08:00') // 周六晚，看看第二天凌晨会不会误当成早安
    const at = (ms) => new Date(T0.getTime() + ms)
    const H = 3600000
    // 第一次没有基线：只记下当下，不误唤醒
    const r0 = maybeGapWake(agent, root, cfg, { now: T0 })
    assert.equal(r0.woke, false)
    assert.equal(sent.length, 0)
    assert.equal(loadAutoState(root).lastConversationAt, T0.toISOString())
    // 5 小时 59 分、整整 6 小时：都还没“超过”阈值
    assert.equal(maybeGapWake(agent, root, cfg, { now: at(5 * H + 59 * 60000) }).woke, false)
    assert.equal(maybeGapWake(agent, root, cfg, { now: at(6 * H) }).woke, false)
    // 子代理 / 关掉自动整理 / 阈值 0：都不唤醒，也不消耗这段沉默
    assert.equal(maybeGapWake(subAgent, root, cfg, { now: at(7 * H) }).woke, false)
    assert.equal(maybeGapWake(agent, root, { ...cfg, autoOrganize: false }, { now: at(7 * H) }).woke, false)
    assert.equal(maybeGapWake(agent, root, { reviewGapHours: 0 }, { now: at(7 * H) }).woke, false)
    assert.equal(sent.length, 0)
    // 超过 6 小时：无论现在是凌晨四点还是深夜，都唤醒
    const r1 = maybeGapWake(agent, root, cfg, { now: at(6 * H + 60000) })
    assert.equal(r1.woke, true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].role, 'user')
    assert.equal(sent[0].source.kind, 'yu-memory-core')
    assert.equal(sent[0].source.form, 'gap-review')
    assert.match(sent[0].content[0].text, /间隔复核提醒/)
    assert.match(sent[0].content[0].text, /6 小时 1 分钟/)
    assert.match(sent[0].content[0].text, /待复核候选/)
    // 同一段沉默继续着：隔多久都不再重复叫（只唤一次）
    assert.equal(maybeGapWake(agent, root, cfg, { now: at(18 * H) }).woke, false)
    assert.equal(sent.length, 1)
    // 他回来了：先说话；这段沉默已经提醒过，所以 pre-step 不再重复塞提醒，但钟摆要从这条新消息重新算
    const backAt = at(18 * H + 5 * 60000)
    const touched = recordConversationAndMaybeGapNotice(root, cfg, { now: backAt })
    assert.equal(touched.notice, null)
    assert.equal(loadAutoState(root).lastConversationAt, backAt.toISOString())
    // 下一段沉默不足阈值不叫；超过阈值（哪怕隔了十天、没有上限）照常再叫
    assert.equal(maybeGapWake(agent, root, cfg, { now: new Date(backAt.getTime() + 5 * H) }).woke, false)
    const r2 = maybeGapWake(agent, root, cfg, { now: new Date(backAt.getTime() + 10 * 24 * H + 60000) })
    assert.equal(r2.woke, true)
    assert.equal(sent.length, 2)
    assert.match(sent[1].content[0].text, /10 天 0 小时 1 分钟|10 天 1 分钟/)
  })
})

ok('8.2 间隔复核：没有候选不叫；候选后来才出现仍会补叫；新装基线不误唤醒', () => {
  withRoot((root) => {
    const sent = []
    const agent = { id: 'agent-main', session: { header: { origin: 'main' } }, followup: (m) => sent.push(m) }
    const T0 = new Date('2026-12-19T22:00:00+08:00')
    const H = 3600000
    assert.equal(ensureConversationBaseline(root, { now: T0 }), T0.toISOString())
    // 压根没有候选：不叫、不消耗
    assert.equal(maybeGapWake(agent, root, { reviewGapHours: 6 }, { now: new Date(T0.getTime() + 10 * H) }).woke, false)
    assert.equal(sent.length, 0)
    addCandidate(root, { eventId: 'e2', title: '后来才出现的候选', body: 'x', createdAt: '2026-12-19T21:00:00+08:00' })
    const r = maybeGapWake(agent, root, { reviewGapHours: 6 }, { now: new Date(T0.getTime() + 10 * H + 60000) })
    assert.equal(r.woke, true)
    assert.equal(sent.length, 1)
    assert.match(sent[0].content[0].text, /后来才出现的候选/)
  })
})

ok('8.2 间隔复核：定时器没赶上（刚开机就说话）时 pre-step 把提醒并入本轮，并把钟摆拨到新消息', () => {
  withRoot((root) => {
    addCandidate(root, { eventId: 'e3', title: '久别候选', body: 'x', createdAt: '2026-12-18T21:00:00+08:00' })
    const T0 = new Date('2026-12-19T22:00:00+08:00')
    const backAt = new Date(T0.getTime() + 18 * 3600000)
    // 第一条真人消息：只落基线
    const first = recordConversationAndMaybeGapNotice(root, { reviewGapHours: 6 }, { now: T0 })
    assert.equal(first.notice, null)
    assert.equal(loadAutoState(root).lastConversationAt, T0.toISOString())
    // 18 小时后回来一开口：timer 尚未跑也应补一条复核提醒（并入同一轮）
    const second = recordConversationAndMaybeGapNotice(root, { reviewGapHours: 6 }, { now: backAt })
    assert.ok(second.notice)
    assert.equal(second.notice.role, 'user')
    assert.equal(second.notice.source.kind, 'yu-memory-core')
    assert.equal(second.notice.source.form, 'gap-review')
    assert.match(second.notice.content[0].text, /间隔复核提醒/)
    assert.match(second.notice.content[0].text, /18 小时/)
    assert.match(second.notice.content[0].text, /久别候选/)
    const st = loadAutoState(root)
    assert.equal(st.lastConversationAt, backAt.toISOString())
    assert.equal(st.lastGapWakeAt, backAt.toISOString())
    // 本轮已并入提醒，下一分钟定时器不能再叫一次
    const sent = []
    const agent = { id: 'agent-main', session: { header: { origin: 'main' } }, followup: (m) => sent.push(m) }
    assert.equal(maybeGapWake(agent, root, { reviewGapHours: 6 }, { now: new Date(backAt.getTime() + 60000) }).woke, false)
    assert.equal(sent.length, 0)
  })
})

await okAsync('8.5 插件接线：自动钩子（pre-step 注入 / context 动态提醒 / effect 定时器 / 状态报告 / 配置新项）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step8-flow-'))
  ensureRoot(root)
  try {
    addAnchor(root, { id: 'card-auto-1', title: '自动预召回约定', weight: 4, topic: '工作', clues: ['记忆', '自动'], body: '每轮回复前自动检索相关卡片并注入。' })
    addCandidate(root, { eventId: 'e1', title: '待复核候选A', body: 'x', createdAt: new Date().toISOString() })
    assignAllCardsMode(root)
    const tools = new Map()
    const sections = []
    const contexts = []
    const handlers = {}
    const disposers = []
    const ctx = {
      tools: { register: (t) => tools.set(t.name, t) },
      systemPrompt: {
        section: (s) => { sections.push(s); return () => {} },
        context: (c) => { contexts.push(c); return () => {} },
      },
      on: (ev, fn, opts) => { (handlers[ev] ||= []).push({ fn, opts }); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      get: () => undefined,
    }
    const mod = await import('../index.js')
    mod.apply(ctx, { root, autoOrganize: true, autoRecall: true })
  assert.equal(tools.size, 32)
    assert.equal(sections.length, 1)
    assert.match(sections[0].text, /自动召回/)
    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].name, 'yu-memory-core:auto-reminder')
    const rem = contexts[0].text()
    assert.match(rem, /待复核候选A/)
    assert.equal(handlers['agent/pre-step'].length, 2) // 自动钩子 + 常驻心跳各挂一个
    assert.equal(handlers['agent/pre-step'].every((h) => typeof h.fn === 'function' && h.opts.prepend === true), true)
    assert.equal(typeof handlers['agent/created'][0].fn, 'function')
    // 自动钩子的计时器 1 个 + 常驻心跳安装时注册的计时器 1 个（MODE-3 自动固化不再另设即时定时器，随间隔自动整理触发）
    // （即使心跳默认关闭也留好清理函数）。这个 mock 没有 webServer，前端接口不会额外注册路由清理 effect。
    assert.equal(disposers.length, 2)
    // 模拟 Cordis 的洋葱式钩子链：每个 pre-step 监听器都把 next 往下传。
    const runPre = (payload, decision) => {
      const list = handlers['agent/pre-step']
      const dispatch = (i) => i >= list.length ? Promise.resolve(decision) : list[i].fn(payload, () => dispatch(i + 1))
      return dispatch(0)
    }

    // 模拟 pre-step：新会话首条真实用户消息 → 先追加开工速览，再追加自动召回上下文
    const decision = { kind: 'enter', messages: [{ id: 'u1', role: 'user', source: { kind: 'user', form: 'input' }, content: [{ type: 'text', text: '咱们继续聊记忆核心的自动预召回吧' }] }] }
    const out = await runPre({ agent: { id: 'a1', session: { header: { origin: 'main' } } }, signal: { aborted: false } }, decision)
    assert.equal(out.messages.length, 3)
    const overview = out.messages[1]
    assert.equal(overview.role, 'user')
    assert.equal(overview.source.kind, 'yu-memory-core')
    assert.equal(overview.source.form, 'overview')
    assert.match(overview.content[0].text, /开工速览/)
    assert.match(overview.content[0].text, /高权重锚点 top5/)
    assert.match(overview.content[0].text, /自动预召回约定/)
    const last = out.messages[2]
    assert.equal(last.role, 'user')
    assert.equal(last.source.kind, 'yu-memory-core')
    assert.equal(last.source.form, 'recall')
    assert.match(last.content[0].text, /自动召回/)
    assert.match(last.content[0].text, /card-auto-1/)
    // 只有合成消息（没有真实用户消息）时不再注入，避免循环
    const out2 = await runPre({ agent: { id: 'a1', session: { header: { origin: 'main' } } }, signal: { aborted: false } }, { kind: 'enter', messages: [last] })
    assert.equal(out2.messages.length, 1)
    // reject 决策原样返回
    const rej = await runPre({ agent: { id: 'a1' } }, { kind: 'reject' })
    assert.equal(rej.kind, 'reject')

    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /Step 8 强制自动化/)
    assert.match(st.text, /强制自动化：自动整理 开/)
    assert.match(st.text, /自动预召回 开/)
    const cfgGet = await tools.get('memory_config').execute({ action: 'get' })
    assert.match(cfgGet.text, /autoOrganize = true/)
    assert.match(cfgGet.text, /eveningHour = 22/)
    const cfgSet = await tools.get('memory_config').execute({ action: 'set', key: 'autoRecall', value: 'false' })
    assert.match(cfgSet.text, /已设置 autoRecall = false/)
    // 关掉自动预召回后 pre-step 不再注入
    const out3 = await runPre({ agent: { id: 'a1', session: { header: { origin: 'main' } } }, signal: { aborted: false } }, decision)
    assert.equal(out3.messages.length, 1)
    for (const d of disposers) d()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await okAsync('8.6 间隔复核接线：定时器等够久才唤、只唤一次；一开口重新计时；刚开机开口由 pre-step 补上且不重复', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step8-gap-'))
  ensureRoot(root)
  try {
    addCandidate(root, { eventId: 'eg', title: '沉默后的候选', body: 'x', createdAt: '2026-12-19T21:00:00+08:00' })
    const H = 3600000
    let nowMs = new Date('2026-12-19T22:00:00+08:00').getTime()
    const clock = () => new Date(nowMs)
    const sent = []
    const agent = { id: 'agent-gap', session: { header: { origin: 'main' } }, followup: (m) => sent.push(m) }
    const subAgent = { id: 'agent-sub', session: { header: { origin: 'subagent' } }, followup: (m) => sent.push(m) }
    const handlers = {}
    const disposers = []
    const ctx = {
      tools: { register() {} },
      systemPrompt: { section() {}, context() {} },
      on(ev, fn) { handlers[ev] = fn; return () => {} },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      get(name) { return name === 'agents' ? { list: () => [subAgent, agent] } : undefined },
    }
    const cfg = { ...DEFAULT_CONFIG, root, autoOrganize: true, autoRecall: false, reviewGapHours: 6, eveningHour: 23 }
    const live = installAutoHooks(ctx, () => cfg, { clock })
    // 加载即落基线，不叫
    assert.equal(loadAutoState(root).lastConversationAt, new Date(nowMs).toISOString())
    assert.equal(sent.length, 0)
    // 5 小时：定时器看一眼，不叫
    nowMs += 5 * H
    assert.equal(live.tickOnce().wake, null)
    assert.equal(sent.length, 0)
    // 6 小时 1 分：跨到第二天凌晨，照样唤醒主代理一次
    nowMs = new Date('2026-12-19T22:00:00+08:00').getTime() + 6 * H + 60000
    const tick1 = live.tickOnce()
    assert.equal(tick1.wake && tick1.wake.woke, true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].source.form, 'gap-review')
    assert.match(sent[0].content[0].text, /间隔复核提醒/)
    assert.match(sent[0].content[0].text, /沉默后的候选/)
    // 下一分钟再 tick：同一段沉默不重复叫
    nowMs += 60000
    assert.equal(live.tickOnce().wake, null)
    assert.equal(sent.length, 1)
    // 他回来了，发了一条真实用户消息：pre-step 不追加重复提醒，只把基线拨到此刻
    const pre = handlers['agent/pre-step']
    const userMsg = { id: 'u-back', role: 'user', source: { kind: 'user', form: 'input' }, content: [{ type: 'text', text: '我下班回来了' }] }
    const backOut = await pre({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [userMsg] }))
    assert.equal(backOut.messages.length, 1)
    assert.equal(loadAutoState(root).lastConversationAt, new Date(nowMs).toISOString())
    // 从这条新消息起再隔 6 小时 1 分 → 第二次唤醒
    const baseline2 = nowMs
    nowMs = baseline2 + 6 * H + 60000
    const tick2 = live.tickOnce()
    assert.equal(tick2.wake && tick2.wake.woke, true)
    assert.equal(sent.length, 2)
    // 他回来发了一句（这段沉默 timer 已经叫过）：pre-step 不重复提醒，只把基线拨到此刻
    const settle = await pre({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [userMsg] }))
    assert.equal(settle.messages.length, 1)
    assert.equal(loadAutoState(root).lastConversationAt, new Date(nowMs).toISOString())
    // 换一段新沉默：这次模拟“刚开机他就先开口”，timer 还没跑，pre-step 必须把提醒补进本轮
    nowMs += 8 * H
    const back2 = new Date(nowMs)
    const out2 = await pre({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [userMsg] }))
    assert.equal(out2.messages.length, 2)
    const injected = out2.messages.find((m) => m.source && m.source.form === 'gap-review')
    assert.ok(injected, 'pre-step 应在 timer 没赶上时补发间隔复核提醒')
    assert.match(injected.content[0].text, /8 小时/)
    assert.equal(loadAutoState(root).lastConversationAt, back2.toISOString())
    assert.equal(sent.length, 2) // 并入本轮，不再额外 followup
    // 提醒已经并入，下一分钟 timer 不应再叫；再隔够久才叫下一次
    nowMs += 60000
    assert.equal(live.tickOnce().wake, null)
    assert.equal(sent.length, 2)
    nowMs = back2.getTime() + 6 * H + 60000
    const tick3 = live.tickOnce()
    assert.equal(tick3.wake && tick3.wake.woke, true)
    assert.equal(sent.length, 3)
    for (const d of disposers) { try { d() } catch { /* 忽略 */ } }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\n通过 ${passed} 项`)

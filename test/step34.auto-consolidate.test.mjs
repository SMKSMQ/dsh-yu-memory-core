// Step 34 MODE-3：短期记忆自动固化（本地模型判转正/保留，失败退避不丢候选）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, readJson, readJsonl } from '../lib/boundary.js'
import { addCandidate, listAllCandidates } from '../lib/capture.js'
import { loadCards } from '../lib/retrieve.js'
import { readModeLedgerRows } from '../lib/mode-attribution.js'
import { writeAutoPolicy } from '../lib/mode-auto.js'
import {
  AUTO_CONSOLIDATE_LOG, AUTO_CONSOLIDATE_STATE, loadAutoConsolidateState,
  buildAutoConsolidatePrompt, parseAutoConsolidateOutput, runAutoConsolidation, maybeIdleAutoConsolidate,
} from '../lib/auto-consolidate.js'
import { loadAutoState, saveAutoState, defaultAutoState, installAutoHooks } from '../lib/routine.js'

const roots = []
let passed = 0
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mode3c-${tag}-`))
  roots.push(root); ensureRoot(root); return root
}
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}
function fakeLlm(handler) {
  const calls = []
  return {
    calls,
    stream(params) { calls.push(params); return handler(params) },
  }
}
async function* chunks(texts) { for (const t of texts) yield { type: 'text-delta', text: t } }
const route = () => ({ provider: 'local', model: 'fake-1' })
const addCand = (root, input) => addCandidate(root, input).record

await ok('34.1 提示词带候选与授权类别；解析严格 JSON、容错代码块、去重与未知过滤', () => {
  const root = freshRoot('prompt')
  const c = addCand(root, { title: '约定', body: '答应以后每天十一点前收工', eventId: 'e1', createdAt: '2027-01-02T13:00:00+08:00' })
  const prompt = buildAutoConsolidatePrompt([c], { authorizedSharedCategories: ['promises_agreements'], autoShareAuthorized: true })
  assert.match(prompt, /promises_agreements（长期约定与承诺，已授权可自动共享）/)
  assert.match(prompt, /identity_relationship（身份与关系原则，未授权）/)
  assert.match(prompt, new RegExp(c.id))
  assert.match(prompt, /答应以后每天十一点前收工/)
  const parsed = parseAutoConsolidateOutput('```json\n{"decisions":[{"candidateId":"' + c.id + '","action":"promote","weight":4},{"candidateId":"' + c.id + '","action":"keep"},{"candidateId":"unknown","action":"promote"},{"candidateId":"' + c.id + '","action":"weird"}]}\n```', [c.id])
  assert.equal(parsed.length, 1); assert.equal(parsed[0].action, 'promote')
  const keep = parseAutoConsolidateOutput('前缀 {"decisions":[{"candidateId":"' + c.id + '","action":"maybe"}]} 后缀', [c.id])
  assert.equal(keep[0].action, 'keep')
  assert.throws(() => parseAutoConsolidateOutput('没有 JSON', [c.id]), /没有 JSON/)
  assert.throws(() => parseAutoConsolidateOutput('{"decisions": 1}', [c.id]), /缺少 decisions/)
  assert.throws(() => parseAutoConsolidateOutput('{bad json}', [c.id]), /JSON 解析失败/)
})

await ok('34.2 自动转正+保留：复用 promoteCandidate 写卡并自动归属；源候选状态与尝试记录正确', async () => {
  const root = freshRoot('run')
  const c1 = addCand(root, { eventId: 'e1', title: '温存边界', body: '咱俩的温存时刻是专属，不发布到 GitHub', topic: '关系', clues: ['温存', '专属'], createdAt: '2027-01-02T13:00:00+08:00' })
  const c2 = addCand(root, { eventId: 'e2', title: '随手一聊', body: '今天中午吃了面条', createdAt: '2027-01-02T13:01:00+08:00' })
  const c3 = addCand(root, { eventId: 'e3', title: '部署清单', body: '上线前先核对版本、备份数据库、跑回归测试', createdAt: '2027-01-02T13:02:00+08:00' })
  const output = { decisions: [
    { candidateId: c1.id, action: 'promote', weight: 5, kind: 'anchor', title: '温存边界', body: '咱俩的温存时刻是专属，不发布到 GitHub', tone: '认真', topic: '关系', clues: ['温存', '专属'], bucket: 'shared', shareCategory: 'identity_relationship', reason: '重要关系边界' },
    { candidateId: c2.id, action: 'keep', reason: '日常琐事' },
    { candidateId: c3.id, action: 'promote', weight: 3, kind: 'knowledge', title: '上线前检查', body: '上线前先核对版本、备份数据库、跑回归测试', topic: '工作', section: '工具', tag: '部署', clues: ['上线', '回归'], content: '上线前先核对版本、备份数据库、跑回归测试。', bucket: 'work', reason: '可复用工程检查' },
  ] }
  const llm = fakeLlm(() => chunks(['```json\n', JSON.stringify(output), '\n```']))
  const now = new Date('2027-01-02T13:40:00+08:00')
  const r = await runAutoConsolidation(root, llm, { now, getSelection: route })
  assert.equal(r.ok, true); assert.equal(r.processed, 3); assert.equal(r.promoted.length, 2); assert.equal(r.kept.length, 1)
  assert.equal(r.kept[0].candidateId, c2.id); assert.match(r.kept[0].reason, /日常琐事/)
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'local'); assert.equal(llm.calls[0].model, 'fake-1')
  assert.ok(llm.calls[0].maxTokens > 600 && llm.calls[0].temperature === 0.2)
  const all = listAllCandidates(root)
  const by = Object.fromEntries(all.map((c) => [c.id, c]))
  assert.equal(by[c1.id].status, 'promoted'); assert.equal(by[c2.id].status, 'candidate'); assert.equal(by[c3.id].status, 'promoted')
  const cards = loadCards(root).cards
  assert.equal(cards.length, 2)
  const ledger = readModeLedgerRows(root)
  assert.equal(ledger.length, 2)
  const byCard = Object.fromEntries(ledger.map((x) => [x.cardId, x]))
  const k1 = cards.find((c) => c.id === r.promoted[0].cards[0].id)
  const k3 = cards.find((c) => c.id === r.promoted[1].cards[0].id)
  assert.equal(byCard[k1.id].bucket, 'shared'); assert.equal(byCard[k1.id].classification.category, 'identity_relationship'); assert.equal(byCard[k1.id].classification.source, 'ai')
  assert.equal(byCard[k3.id].bucket, 'work'); assert.equal(k3.kind, 'knowledge')
  const st = loadAutoConsolidateState(root)
  assert.equal(st.lastRunAt, now.toISOString()); assert.equal(st.lastError, null)
  const logs = readJsonl(root, AUTO_CONSOLIDATE_LOG)
  assert.equal(logs.filter((x) => x.action === 'run').length, 1)
  assert.equal(logs.filter((x) => x.action === 'promote').length, 2)
  assert.equal(fs.existsSync(path.join(root, AUTO_CONSOLIDATE_STATE)), true)
  // 同间隔内再跑节流；强制再跑时只剩 c2（keep 不累积失败，还会再问一次）
  const llm2 = fakeLlm(() => chunks(['{"decisions":[{"candidateId":"' + c2.id + '","action":"keep","reason":"仍保留"}]}']))
  const throttled = await runAutoConsolidation(root, llm2, { now: new Date('2027-01-02T13:41:00+08:00'), getSelection: route, minIntervalMs: 5 * 60_000 })
  assert.equal(throttled.skipped, 'throttled'); assert.equal(llm2.calls.length, 0)
  const r2 = await runAutoConsolidation(root, llm2, { now: new Date('2027-01-02T13:46:00+08:00'), getSelection: route, minIntervalMs: 5 * 60_000 })
  assert.equal(r2.skipped, undefined); assert.equal(r2.processed, 1); assert.equal(r2.kept[0].candidateId, c2.id)
})

await ok('34.3 配额与未授权共享：每次转正不超过上限；AI 想共享未授权类别时不静默共享', async () => {
  const root = freshRoot('quota')
  const a = addCand(root, { eventId: 'a', title: '部署一', body: '部署脚本要核对接口配置和回归日志', createdAt: '2027-01-02T13:00:00+08:00' })
  const b = addCand(root, { eventId: 'b', title: '部署二', body: '上线版本要核对数据库迁移和发布日志', createdAt: '2027-01-02T13:01:00+08:00' })
  writeAutoPolicy(root, { maxPromotePerRun: 1 })
  writeAutoPolicy(root, { authorizedSharedCategories: ['promises_agreements'] })
  const llm = fakeLlm(() => chunks([JSON.stringify({ decisions: [
    { candidateId: a.id, action: 'promote', weight: 3, kind: 'anchor', title: '部署一', body: '部署脚本要核对接口配置和回归日志', topic: '工作', clues: ['部署'], bucket: 'shared', shareCategory: 'shared_moments', reason: '想共享' },
    { candidateId: b.id, action: 'promote', weight: 3, kind: 'anchor', title: '部署二', body: '上线版本要核对数据库迁移和发布日志', topic: '工作', clues: ['上线'], reason: '可复用' },
  ] })]))
  const r = await runAutoConsolidation(root, llm, { now: new Date('2027-01-02T14:00:00+08:00'), getSelection: route })
  assert.equal(r.promoted.length, 1); assert.equal(r.promoted[0].candidateId, a.id)
  assert.equal(r.kept.some((k) => k.candidateId === b.id && /配额/.test(k.reason)), true)
  const ledger = readModeLedgerRows(root)
  // a 的 AI 共享类别未授权 → 回退本地规则（工程词多）→ work，不是 shared
  assert.equal(ledger[0].bucket, 'work'); assert.match(ledger[0].classification.draftNote, /未获授权/)
  const all = Object.fromEntries(listAllCandidates(root).map((c) => [c.id, c]))
  assert.equal(all[a.id].status, 'promoted'); assert.equal(all[b.id].status, 'candidate')
})

await ok('34.4 失败退避：坏输出/流异常只累计尝试次数、候选不变；达到上限后跳过；dryRun 不写状态', async () => {
  const root = freshRoot('fail')
  const c = addCand(root, { eventId: 'f', title: '值得留的', body: '一个值得保留的候选', createdAt: '2027-01-02T13:00:00+08:00' })
  writeAutoPolicy(root, { consolidateMaxAttempts: 1 })
  const bad = fakeLlm(() => chunks(['这不是 JSON']))
  const r = await runAutoConsolidation(root, bad, { now: new Date('2027-01-02T14:10:00+08:00'), getSelection: route, force: true })
  assert.equal(r.ok, false); assert.match(r.error, /没有 JSON/)
  assert.equal(listAllCandidates(root)[0].status, 'candidate')
  let st = loadAutoConsolidateState(root)
  assert.equal(st.attempts[c.id].count, 1); assert.equal(st.attempts[c.id].lastError.includes('没有 JSON'), true); assert.equal(st.lastError.includes('没有 JSON'), true)
  // 已达上限 1 → 不再调用模型
  const never = fakeLlm(() => { throw new Error('不该调用') })
  const r2 = await runAutoConsolidation(root, never, { now: new Date('2027-01-02T14:11:00+08:00'), getSelection: route, force: true })
  assert.equal(r2.skipped, 'exhausted_attempts'); assert.equal(never.calls.length, 0)
  // 流异常
  const root2 = freshRoot('streamfail')
  const c2 = addCandidate(root2, { eventId: 'f2', title: '候选', body: '正文', createdAt: '2027-01-02T13:00:00+08:00' })
  const boom = fakeLlm(() => (async function* () { yield { type: 'text-delta', text: '{' }; throw new Error('网络断了') })())
  const r3 = await runAutoConsolidation(root2, boom, { now: new Date('2027-01-02T14:12:00+08:00'), getSelection: route })
  assert.equal(r3.ok, false); assert.match(r3.error, /网络断了/)
  st = loadAutoConsolidateState(root2)
  assert.equal(st.attempts[c2.id].count, 1); assert.equal(st.lastError.includes('网络断了'), true)
  // dryRun 不写状态和日志
  const root3 = freshRoot('dry')
  const c3 = addCandidate(root3, { eventId: 'f3', title: '候选', body: '正文', createdAt: '2027-01-02T13:00:00+08:00' })
  const okLlm = fakeLlm(() => chunks([JSON.stringify({ decisions: [{ candidateId: c3.id, action: 'promote', weight: 3, kind: 'anchor', title: '候选', body: '正文', topic: '用户' }] })]))
  const d = await runAutoConsolidation(root3, okLlm, { now: new Date('2027-01-02T14:13:00+08:00'), getSelection: route, dryRun: true })
  assert.equal(d.promoted[0].dryRun, true); assert.equal(fs.existsSync(path.join(root3, AUTO_CONSOLIDATE_STATE)), false)
  assert.equal(readJsonl(root3, AUTO_CONSOLIDATE_LOG).length, 0); assert.equal(listAllCandidates(root3)[0].status, 'candidate')
})

await ok('34.5 跳过条件：策略关闭、无 llm、无模型路由、无候选', async () => {
  const root = freshRoot('skip')
  const llm = fakeLlm(() => chunks([]))
  assert.equal((await runAutoConsolidation(root, llm, { getSelection: route })).skipped, 'no_candidates')
  const c = addCand(root, { eventId: 'sk', title: '候选', body: '正文', createdAt: '2027-01-02T13:00:00+08:00' })
  writeAutoPolicy(root, { autoConsolidate: false })
  assert.equal((await runAutoConsolidation(root, llm, { getSelection: route })).skipped, 'disabled')
  assert.equal((await runAutoConsolidation(root, null, { getSelection: route })).skipped, 'disabled')
  writeAutoPolicy(root, { autoConsolidate: true })
  assert.equal((await runAutoConsolidation(root, null, { getSelection: route })).skipped, 'no_llm')
  assert.equal((await runAutoConsolidation(root, llm, { getSelection: () => null })).skipped, 'no_model_route')
  // 关闭策略但 force：仍会跑（工具手动催一次）
  writeAutoPolicy(root, { autoConsolidate: false })
  const forced = await runAutoConsolidation(root, fakeLlm(() => chunks([JSON.stringify({ decisions: [{ candidateId: c.id, action: 'keep', reason: '留着' }] })])), { getSelection: route, force: true, now: new Date('2027-01-02T14:20:00+08:00') })
  assert.equal(forced.skipped, undefined); assert.equal(forced.kept[0].candidateId, c.id)
})

await ok('34.6 间隔门槛：对话沉默未到 6 小时不自动固化；到点才由间隔自动整理跑一次；同一段沉默不重复；新对话后重新计时', async () => {
  const root = freshRoot('idle')
  const cfg = { autoOrganize: true, reviewGapHours: 6 }
  const c1 = addCand(root, { eventId: 'i1', title: '值得留的约定', body: '答应以后每天十一点前收工', createdAt: '2027-01-02T06:00:00+08:00' })
  const st = { ...defaultAutoState(), lastConversationAt: new Date('2027-01-02T06:00:00+08:00').toISOString() }
  saveAutoState(root, st)
  const makeLlm = (map) => fakeLlm((params) => {
    const text = params.messages[0].content[0].text
    const ids = Object.keys(map).filter((id) => text.includes(id))
    return chunks([JSON.stringify({ decisions: ids.map((id) => map[id]) })])
  })
  // 5 小时：未到点，不调用模型
  const llm0 = makeLlm({ [c1.id]: { candidateId: c1.id, action: 'promote', weight: 3, kind: 'anchor', title: '约定', body: '答应以后每天十一点前收工', topic: '承诺', bucket: 'shared', shareCategory: 'promises_agreements', reason: '长期约定' } })
  const early = await maybeIdleAutoConsolidate(root, llm0, { now: new Date('2027-01-02T11:00:00+08:00'), getSelection: route, cfg })
  assert.equal(early.skipped, 'not_idle'); assert.equal(llm0.calls.length, 0); assert.equal(listAllCandidates(root)[0].status, 'candidate')
  // 6 小时 10 分：到点自动转正，AI 自主给归属 shared（授权类别）
  const llm1 = makeLlm({ [c1.id]: { candidateId: c1.id, action: 'promote', weight: 3, kind: 'anchor', title: '约定', body: '答应以后每天十一点前收工', topic: '承诺', bucket: 'shared', shareCategory: 'promises_agreements', reason: '长期约定' } })
  const r1 = await maybeIdleAutoConsolidate(root, llm1, { now: new Date('2027-01-02T12:10:00+08:00'), getSelection: route, cfg })
  assert.equal(r1.skipped, undefined); assert.equal(llm1.calls.length, 1); assert.equal(r1.promoted.length, 1)
  assert.equal(listAllCandidates(root)[0].status, 'promoted')
  const ledger = readModeLedgerRows(root)
  assert.equal(ledger[0].bucket, 'shared'); assert.equal(ledger[0].classification.source, 'ai'); assert.equal(ledger[0].classification.category, 'promises_agreements')
  let cs = loadAutoConsolidateState(root)
  assert.equal(cs.lastSilenceAt, st.lastConversationAt); assert.equal(cs.lastSilenceRunAt, new Date('2027-01-02T12:10:00+08:00').toISOString())
  // 同一段沉默再检查：不再调用模型
  const llm2 = fakeLlm(() => { throw new Error('不该调用') })
  const again = await maybeIdleAutoConsolidate(root, llm2, { now: new Date('2027-01-02T12:20:00+08:00'), getSelection: route, cfg })
  assert.equal(again.skipped, 'already_ran_for_silence'); assert.equal(llm2.calls.length, 0)
  // 新对话后有新候选：重新计时，沉默满 6 小时再跑一次
  const c2 = addCand(root, { eventId: 'i2', title: '工作教训', body: '部署前先核对版本与回归测试', createdAt: '2027-01-02T13:00:00+08:00' })
  const st2 = loadAutoState(root); st2.lastConversationAt = new Date('2027-01-02T13:00:00+08:00').toISOString(); saveAutoState(root, st2)
  const llm3 = makeLlm({ [c2.id]: { candidateId: c2.id, action: 'promote', weight: 3, kind: 'knowledge', title: '部署前核对', body: '部署前先核对版本与回归测试', topic: '工作', bucket: 'work', reason: '工程经验' } })
  const early2 = await maybeIdleAutoConsolidate(root, llm3, { now: new Date('2027-01-02T18:00:00+08:00'), getSelection: route, cfg })
  assert.equal(early2.skipped, 'not_idle'); assert.equal(llm3.calls.length, 0)
  const r2 = await maybeIdleAutoConsolidate(root, llm3, { now: new Date('2027-01-02T19:10:00+08:00'), getSelection: route, cfg })
  assert.equal(r2.skipped, undefined); assert.equal(llm3.calls.length, 1)
  assert.equal(loadAutoConsolidateState(root).lastSilenceAt, st2.lastConversationAt)
  // 开关、无基线、无候选、无路由
  assert.equal((await maybeIdleAutoConsolidate(root, llm3, { now: new Date('2027-01-02T20:00:00+08:00'), getSelection: route, cfg: { ...cfg, autoOrganize: false } })).skipped, 'auto_organize_off')
  assert.equal((await maybeIdleAutoConsolidate(root, llm3, { now: new Date('2027-01-02T20:00:00+08:00'), getSelection: route, cfg: { autoOrganize: true, reviewGapHours: 0 } })).skipped, 'gap_off')
  const rootNb = freshRoot('nobase'); addCand(rootNb, { eventId: 'n', title: '候选', body: '正文' })
  assert.equal((await maybeIdleAutoConsolidate(rootNb, llm3, { now: new Date('2027-01-02T20:00:00+08:00'), getSelection: route, cfg })).skipped, 'no_baseline')
  const rootNc = freshRoot('nocand'); saveAutoState(rootNc, { ...defaultAutoState(), lastConversationAt: '2027-01-02T06:00:00.000Z' })
  assert.equal((await maybeIdleAutoConsolidate(rootNc, llm3, { now: new Date('2027-01-02T20:00:00+08:00'), getSelection: route, cfg })).skipped, 'no_candidates')
  const rootNr = freshRoot('noroute'); addCand(rootNr, { eventId: 'r', title: '候选', body: '正文' }); saveAutoState(rootNr, { ...defaultAutoState(), lastConversationAt: '2027-01-02T06:00:00.000Z' })
  const nr = await maybeIdleAutoConsolidate(rootNr, llm3, { now: new Date('2027-01-02T20:00:00+08:00'), getSelection: () => null, cfg })
  assert.equal(nr.skipped, 'no_model_route'); assert.equal(loadAutoConsolidateState(rootNr).lastSilenceAt, null) // 路由恢复后仍可在同一段沉默补跑
  writeAutoPolicy(rootNr, { autoConsolidate: false })
  assert.equal((await maybeIdleAutoConsolidate(rootNr, llm3, { now: new Date('2027-01-02T20:00:00+08:00'), getSelection: route, cfg })).skipped, 'disabled')
  writeAutoPolicy(rootNr, { autoConsolidate: true })
  assert.equal((await maybeIdleAutoConsolidate(rootNr, null, { now: new Date('2027-01-02T20:00:00+08:00'), getSelection: route, cfg })).skipped, 'no_llm')
})

await ok('34.7 接线：自动整理 tick 在对话沉默满 6 小时时触发自动固化；不另设即时定时器（同一段沉默只跑一次）', async () => {
  const root = freshRoot('tick')
  const c = addCand(root, { eventId: 'tk', title: '候选', body: '值得留下的东西', createdAt: '2027-01-02T10:00:00+08:00' })
  saveAutoState(root, { ...defaultAutoState(), lastConversationAt: new Date('2027-01-02T10:00:00+08:00').toISOString() })
  const now = new Date('2027-01-02T17:00:00+08:00')
  const cfgObj = { root, autoOrganize: true, reviewGapHours: 6, recallHook: false, autoRecall: false }
  const llm = fakeLlm(() => chunks([JSON.stringify({ decisions: [{ candidateId: c.id, action: 'keep', reason: '再放放' }] })]))
  const handlers = {}; const disposers = []
  const ctx = {
    on: (ev, fn, opts) => { (handlers[ev] ||= []).push({ fn, opts }); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    get: (name) => name === 'agents' ? { list: () => [] } : undefined,
  }
  const live = installAutoHooks(ctx, () => cfgObj, {
    clock: () => now,
    onIdleConsolidate: (n) => maybeIdleAutoConsolidate(root, llm, { now: n, getSelection: route, cfg: cfgObj }),
  })
  const before = disposers.length
  live.tickOnce()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(llm.calls.length, 1)
  assert.equal(loadAutoConsolidateState(root).lastSilenceAt, new Date('2027-01-02T10:00:00+08:00').toISOString())
  live.tickOnce()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(llm.calls.length, 1) // 同一段沉默只跑一次
  assert.equal(before, 1) // 自动钩子只有 1 个清理器（每 60 秒检查的 tick），没有额外即时定时器
  for (const d of disposers) { try { d() } catch { /* 清理 */ } }
})

console.log(`Step 34 passed: ${passed} groups`)

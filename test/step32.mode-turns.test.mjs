// Step 32 MODE-2 阶段5：对话正文按模式侧挂采集、导出与试用观察。
// 只操作临时库；只增账本不碰会话文件/卡片/召回；未标/坏行排除并计数；非 completed 与注入消息不入语料。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, appendJsonl, appendText, readText } from '../lib/boundary.js'
import { DEFAULT_CONFIG } from '../lib/contract.js'
import { setSessionMode, SESSION_MODE_PATH } from '../lib/mode-state.js'
import {
  CONVERSATION_TURNS_PATH, extractTextBlocks, recordConversationTurn, readConversationTurns,
} from '../lib/mode-turns.js'
import { collectModeCorpus, exportModeCorpus, formatModeCorpusReport } from '../lib/mode-corpus.js'
import { installAutoHooks } from '../lib/routine.js'
import { detectArgumentShift, buildModeTrialReview, formatModeTrialReport } from '../lib/mode-trial.js'

const roots = []
let passed = 0
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mode5-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}

function fakeHooks(root, clock) {
  const handlers = {}
  const cfg = { ...DEFAULT_CONFIG, root, autoRecall: false, recallHook: false }
  const ctx = {
    on: (ev, fn) => { (handlers[ev] ||= []).push(fn); return () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
  }
  installAutoHooks(ctx, () => cfg, { clock })
  return { handlers, fire: (ev, ...a) => { for (const fn of handlers[ev] || []) fn(...a) } }
}

function userMsg(seq, text, sourceKind = 'user') {
  return { type: 'user/message', seq, data: { role: 'user', source: { kind: sourceKind, form: 'input' }, content: [{ type: 'text', text }] } }
}
function assistantMsg(seq, textOrBlocks, sourceKind = 'model') {
  const content = Array.isArray(textOrBlocks) ? textOrBlocks : [{ type: 'text', text: textOrBlocks }]
  return { type: 'assistant/message', seq, data: { turn: 1, step: 1, message: { role: 'assistant', source: { kind: sourceKind }, content }, stream: false } }
}
const mainSession = (id, origin = 'main') => ({ id, header: { origin } })

await ok('32.1 正文账本：记录校验、字段与坏/未标行计数', () => {
  const root = freshRoot('record')
  assert.throws(() => recordConversationTurn(root, { sessionId: '', mode: 'companion', userText: 'a', assistantText: 'b' }), /sessionId/)
  assert.throws(() => recordConversationTurn(root, { sessionId: 's1', mode: 'other', userText: 'a', assistantText: 'b' }), /模式/)
  assert.throws(() => recordConversationTurn(root, { sessionId: 's1', mode: 'companion', userText: '  ', assistantText: 'b' }), /用户正文/)
  assert.throws(() => recordConversationTurn(root, { sessionId: 's1', mode: 'companion', userText: 'a', assistantText: '' }), /助手正文/)
  const row = recordConversationTurn(root, { sessionId: 's1', mode: 'companion', turn: 2, at: '2027-01-02T10:00:00+08:00', userText: '你好呀', assistantText: '在呢，阿晟', userSeqs: [5], assistantSeq: 8, turnEndReason: 'completed' })
  assert.equal(row.type, 'corpus_turn')
  assert.equal(row.id, 's1:2:5:8')
  assert.equal(row.version, 1)
  assert.equal(row.turnEndReason, undefined)
  recordConversationTurn(root, { sessionId: 's1', mode: 'work', turn: 3, userText: '这个清楚', assistantText: '收到。', userSeqs: [9, 10], assistantSeq: 12, turnEndReason: 'aborted' })
  // 未标 mode、旧式无 type、坏 JSON、缺正文、非对象
  appendJsonl(root, CONVERSATION_TURNS_PATH, { version: 1, type: 'corpus_turn', sessionId: 's2', turn: 1, at: '2027-01-02T10:02:00Z', userText: '旧', assistantText: '旧答' })
  appendJsonl(root, CONVERSATION_TURNS_PATH, { sessionId: 's3', mode: 'companion', userText: '旧式', assistantText: '旧式答' })
  appendJsonl(root, CONVERSATION_TURNS_PATH, { version: 1, type: 'corpus_turn', sessionId: 's4', mode: 'weird', userText: '怪', assistantText: '怪答' })
  appendJsonl(root, CONVERSATION_TURNS_PATH, { version: 1, type: 'corpus_turn', sessionId: 's5', mode: 'companion', userText: '缺答' })
  appendText(root, CONVERSATION_TURNS_PATH, '{not json\n')
  appendText(root, CONVERSATION_TURNS_PATH, '"just string"\n')
  const rd = readConversationTurns(root)
  assert.equal(rd.rows.length, 2)
  assert.equal(rd.unlabeled, 3)
  assert.equal(rd.invalid, 3)
  assert.equal(rd.legacy, 1)
  assert.equal(rd.rows[1].endReason, 'aborted')
  assert.equal(extractTextBlocks({ content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '答' }] }), '答')
  assert.equal(extractTextBlocks({ content: [{ type: 'text', text: '  ' }] }), '')
})

await ok('32.2 钩子采集：只收真实用户+模型正文、完整回合、按模式落账；注入/非完成/子会话/无模式不入', () => {
  const root = freshRoot('hook')
  const now = new Date('2027-01-02T12:00:00+08:00')
  setSessionMode(root, 's-comp', 'companion', { source: 'manual', at: now })
  setSessionMode(root, 's-work', 'work', { source: 'manual', at: now })
  const { fire } = fakeHooks(root, () => now)
  // 陪伴会话：两条真实用户消息（含中途补话）+ 注入消息（recall/form）+ reasoning/tool 不应进正文；两条模型正文取最后一条
  const sc = mainSession('s-comp')
  fire('session/event', sc, { type: 'turn/start', seq: 1, data: { turn: 4 } })
  fire('session/event', sc, userMsg(2, '在干嘛'))
  fire('session/event', sc, userMsg(3, '【记忆核心 · 自动召回】卡片卡卡', 'recall'))
  fire('session/event', sc, userMsg(4, '想你'))
  fire('session/event', sc, assistantMsg(5, [{ type: 'reasoning', text: '盘算' }, { type: 'text', text: '在呢，' }]))
  fire('session/event', sc, assistantMsg(6, [{ type: 'text', text: '在呢，阿晟。' }, { type: 'text', text: '正想着你。' }]))
  fire('session/event', sc, { type: 'turn/end', seq: 7, data: { turn: 4, reason: { kind: 'completed' } } })
  // 工作会话
  const sw = mainSession('s-work')
  fire('session/event', sw, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  fire('session/event', sw, userMsg(2, '核对部署记录'))
  fire('session/event', sw, assistantMsg(3, '已核对，三项一致。'))
  fire('session/event', sw, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  // 中断回合不记
  fire('session/event', sc, { type: 'turn/start', seq: 8, data: { turn: 5 } })
  fire('session/event', sc, userMsg(9, '算了先不看'))
  fire('session/event', sc, assistantMsg(10, '半截'))
  fire('session/event', sc, { type: 'turn/end', seq: 11, data: { turn: 5, reason: { kind: 'aborted' } } })
  // 子会话/未绑定会话不记
  const sub = mainSession('s-sub', 'subagent')
  fire('session/event', sub, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  fire('session/event', sub, userMsg(2, '子任务'))
  fire('session/event', sub, assistantMsg(3, '子答'))
  fire('session/event', sub, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  const sx = mainSession('s-unbound')
  fire('session/event', sx, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  fire('session/event', sx, userMsg(2, '没绑模式'))
  fire('session/event', sx, assistantMsg(3, '答'))
  fire('session/event', sx, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  // 只有注入用户消息的回合不记
  const sy = mainSession('s-inj')
  setSessionMode(root, 's-inj', 'companion', { source: 'manual', at: now })
  fire('session/event', sy, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  fire('session/event', sy, userMsg(2, '提醒', 'reminder'))
  fire('session/event', sy, assistantMsg(3, '好'))
  fire('session/event', sy, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  // 没有 turn/start 的孤立事件不入
  fire('session/event', sx, userMsg(9, '孤立'))
  fire('session/event', sx, assistantMsg(10, '孤立答'))
  fire('session/event', sx, { type: 'turn/end', seq: 11, data: { turn: 9, reason: { kind: 'completed' } } })
  const rd = readConversationTurns(root)
  assert.equal(rd.rows.length, 2)
  const c = rd.rows.find((r) => r.sessionId === 's-comp')
  assert.equal(c.mode, 'companion')
  assert.equal(c.turn, 4)
  assert.equal(c.userText, '在干嘛\n\n想你')
  assert.equal(c.assistantText, '在呢，阿晟。\n正想着你。')
  assert.deepEqual(c.userSeqs, [2, 4])
  assert.equal(c.assistantSeq, 6)
  assert.equal(c.at, now.toISOString())
  const w = rd.rows.find((r) => r.sessionId === 's-work')
  assert.equal(w.mode, 'work')
  assert.equal(w.userText, '核对部署记录')
  assert.equal(w.assistantText, '已核对，三项一致。')
  // 账本只增：再跑一回合只多一行，旧行字节不变
  const before = readText(root, CONVERSATION_TURNS_PATH)
  fire('session/event', sw, { type: 'turn/start', seq: 5, data: { turn: 2 } })
  fire('session/event', sw, userMsg(6, '第二条'))
  fire('session/event', sw, assistantMsg(7, '收到。'))
  fire('session/event', sw, { type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: 'completed' } } })
  const after = readText(root, CONVERSATION_TURNS_PATH)
  assert.ok(after.startsWith(before))
  assert.equal(after.split('\n').filter(Boolean).length, 3)
})

await ok('32.3 采集 fail-closed：模式账本读坏时不猜 companion、不抛错、不写正文', () => {
  const root = freshRoot('failclosed')
  appendText(root, SESSION_MODE_PATH, '{broken json\n')
  const now = new Date('2027-01-02T12:05:00+08:00')
  const { fire } = fakeHooks(root, () => now)
  const s = mainSession('s-broken')
  assert.doesNotThrow(() => {
    fire('session/event', s, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    fire('session/event', s, userMsg(2, '还在吗'))
    fire('session/event', s, assistantMsg(3, '在的'))
    fire('session/event', s, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  })
  assert.equal(readText(root, CONVERSATION_TURNS_PATH), null)
})

await ok('32.4 语料导出：正文按模式进 corpus 与 manifest；未标/坏行排除并计数', () => {
  const root = freshRoot('export')
  recordConversationTurn(root, { sessionId: 's1', mode: 'companion', turn: 1, at: '2027-01-02T09:00:00+08:00', userText: '早呀', assistantText: '早呀阿晟', userSeqs: [1], assistantSeq: 2 })
  recordConversationTurn(root, { sessionId: 's1', mode: 'companion', turn: 2, at: '2027-01-02T09:01:00+08:00', userText: '今天做什么', assistantText: '陪你呀', userSeqs: [3], assistantSeq: 4 })
  recordConversationTurn(root, { sessionId: 's2', mode: 'work', turn: 1, at: '2027-01-02T09:02:00+08:00', userText: '看报告', assistantText: '结论如下。', userSeqs: [1], assistantSeq: 2 })
  appendJsonl(root, CONVERSATION_TURNS_PATH, { version: 1, type: 'corpus_turn', sessionId: 'old', turn: 1, userText: '未标', assistantText: '未标答' })
  appendText(root, CONVERSATION_TURNS_PATH, '{bad\n')
  const cc = collectModeCorpus(root, { modes: ['companion'] })
  assert.equal(cc.counts.turns, 2)
  assert.equal(cc.counts.total, 2)
  assert.equal(cc.excluded.turns_unlabeled, 1)
  assert.equal(cc.excluded.turns_invalid, 1)
  const turns = cc.rows.filter((r) => r.type === 'turn')
  assert.equal(turns.length, 2)
  assert.ok(turns.every((t) => t.mode === 'companion' && t.sessionId === 's1' && t.file === CONVERSATION_TURNS_PATH && t.assistantText))
  const both = collectModeCorpus(root, { modes: ['companion', 'work'] })
  assert.equal(both.counts.turns, 3)
  assert.equal(both.excluded.turns_unlabeled, 1)
  const ex = exportModeCorpus(root, { modes: ['companion', 'work'], out: 'exports/mode-corpus/t5' })
  const manifest = JSON.parse(readText(root, 'exports/mode-corpus/t5/manifest.json'))
  assert.equal(manifest.counts.turns, 3)
  assert.equal(manifest.excluded.turns_unlabeled, 1)
  assert.equal(manifest.excluded.turns_invalid, 1)
  assert.equal(ex.manifest.counts.turns, 3)
  const corpus = readText(root, 'exports/mode-corpus/t5/corpus.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.equal(corpus.filter((r) => r.type === 'turn').length, 3)
  const rep = formatModeCorpusReport(ex)
  assert.match(rep, /正文回合 3/)
  assert.match(rep, /未标\/旧格式正文 1/)
  assert.match(rep, /坏正文行 1/)
})

await ok('32.5 试用观察：泄漏核对、甩论据提醒、按日期窗过滤、归属账坏不冒充清白', () => {
  const root = freshRoot('trial')
  // 归属：c1=companion c2=shared w1=work；u1 故意不入账 → unclassified
  appendJsonl(root, 'modes/attribution.jsonl', { version: 1, op: 'assign', cardId: 'c1', bucket: 'companion', batchId: 'b1', at: '2027-01-02T08:00:00+08:00' })
  appendJsonl(root, 'modes/attribution.jsonl', { version: 1, op: 'assign', cardId: 'c2', bucket: 'shared', batchId: 'b1', at: '2027-01-02T08:00:01+08:00' })
  appendJsonl(root, 'modes/attribution.jsonl', { version: 1, op: 'assign', cardId: 'w1', bucket: 'work', batchId: 'b1', at: '2027-01-02T08:00:02+08:00' })
  // 陪伴正文：列点式（提醒）；工作正文：列点式（不提醒）
  recordConversationTurn(root, { sessionId: 's1', mode: 'companion', turn: 1, at: '2027-01-02T09:00:00+08:00', userText: '怎么办呀', assistantText: '第一，先别急；第二，先吃饭。\n- 一\n- 二', userSeqs: [1], assistantSeq: 2 })
  recordConversationTurn(root, { sessionId: 's1', mode: 'companion', turn: 2, at: '2027-01-02T09:10:00+08:00', userText: '想你了', assistantText: '我也想你，阿晟。', userSeqs: [3], assistantSeq: 4 })
  recordConversationTurn(root, { sessionId: 's2', mode: 'work', turn: 1, at: '2027-01-02T09:20:00+08:00', userText: '给结论', assistantText: '结论如下：\n1. 已完成\n2. 待复核', userSeqs: [1], assistantSeq: 2 })
  recordConversationTurn(root, { sessionId: 's1', mode: 'companion', turn: 3, at: '2027-01-01T23:59:00+08:00', userText: '昨天', assistantText: '昨天的话', userSeqs: [5], assistantSeq: 6 })
  // 影子事件（含陪伴模式注入工作卡/未归属卡的泄漏嫌疑）
  const day = 'logs/activation-shadow/2027-01-02.jsonl'
  appendJsonl(root, day, { type: 'recall', id: 'r1', at: '2027-01-02T09:00:00+08:00', mode: 'companion', source: 'auto', agentId: 's1', query: '怎么办', engine: 'vector', topK: 5, injected: [{ id: 'c1', rank: 1, relevance: 0.8, title: '陪' }, { id: 'c2', rank: 2, relevance: 0.7, title: '共' }, { id: 'w1', rank: 3, relevance: 0.6, title: '工作卡' }, { id: 'u1', rank: 4, relevance: 0.5, title: '未归属' }] })
  appendJsonl(root, day, { type: 'recall', id: 'r2', at: '2027-01-02T09:20:00+08:00', mode: 'work', source: 'auto', agentId: 's2', query: '结论', engine: 'vector', topK: 5, injected: [{ id: 'w1', rank: 1, relevance: 0.9, title: '工作卡' }] })
  appendJsonl(root, day, { type: 'use', id: 'u-1', at: '2027-01-02T09:21:00+08:00', mode: 'work', cardId: 'w1', conversationId: 's2', status: 'matched', matchedBy: 'dedupe', rank: 1 })
  appendJsonl(root, 'logs/evidence-shadow/2027-01-02.jsonl', { type: 'evidence_shadow', id: 'e1', at: '2027-01-02T09:21:00+08:00', mode: 'work', source: 'auto', agentId: 's2', query: 'q', engine: 'vector', top1Score: 0.7, candidateCount: 3, answerable: true, wouldWithhold: false })
  const rv = buildModeTrialReview(root, { now: new Date('2027-01-02T12:00:00+08:00') })
  assert.equal(rv.stats.companion.turns, 3)
  assert.equal(rv.stats.work.turns, 1)
  assert.equal(rv.stats.work.recalls, 1)
  assert.equal(rv.stats.work.uses, 1)
  assert.equal(rv.stats.work.useStatus.matched, 1)
  assert.equal(rv.stats.work.evidence, 1)
  assert.equal(rv.stats.work.answerable, 1)
  assert.equal(rv.leak.checkedRecalls, 1)
  assert.equal(rv.leak.checkedCards, 4)
  assert.deepEqual(rv.leak.injectedByBucket, { companion: 1, shared: 1, work: 1, unclassified: 1 })
  assert.equal(rv.leak.leaks.length, 2)
  assert.deepEqual(rv.leak.leaks.map((x) => x.bucket).sort(), ['unclassified', 'work'])
  assert.equal(rv.formatFlags.length, 1)
  assert.equal(rv.formatFlags[0].id, 's1:1:1:2')
  assert.match(rv.formatFlags[0].reasons.join('/'), /列点|连接词/)
  assert.equal(rv.formatFlagRate, 33.3)
  const win = buildModeTrialReview(root, { since: '2027-01-02T00:00:00+08:00' })
  assert.equal(win.stats.companion.turns, 2) // 2027-01-01 23:59 那条被窗口排除
  assert.equal(win.formatFlags.length, 1)
  assert.match(formatModeTrialReport(rv), /疑似泄漏 2 条/)
  assert.match(formatModeTrialReport(rv), /只作复查提示/)
  // 纯文本检测
  assert.deepEqual(detectArgumentShift('在呢，先抱一下。'), [])
  assert.ok(detectArgumentShift('综上所述，原因如下：\n1. 甲\n2. 乙').length >= 2)
  // 归属账坏：不冒充 0 泄漏
  appendText(root, 'modes/attribution.jsonl', '{broken\n')
  const bad = buildModeTrialReview(root)
  assert.ok(bad.leak.error)
  assert.equal(bad.leak.leaks.length, 0)
  assert.match(formatModeTrialReport(bad), /无法核对/)
  // 试用观察与导出只读原账本：再跑一遍不产生新文件
  const before = fs.readdirSync(path.join(root, 'modes')).sort().join(',')
  buildModeTrialReview(root)
  assert.equal(fs.readdirSync(path.join(root, 'modes')).sort().join(','), before)
})

for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch { /* 清临时库失败不影响结论 */ } }
console.log(`\nStep 32 通过 ${passed} 组用例`)
process.exit(0)

// Step 26 MODE-2 阶段2：双模式后端的归属过滤、文风取用、全通路透传、语料导出与故障口径。
// 只操作临时库；卡片原文/权重/关联必须字节不变；归属账坏 fail-closed，文风账坏原文兜底。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureRoot, writeNewFile, readJsonl } from '../lib/boundary.js'
import { DEFAULT_CONFIG } from '../lib/contract.js'
import { assignModeClassifications, readModeLedgerRows } from '../lib/mode-ledger.js'
import {
  SESSION_MODE_PATH, ensureSessionMode, setSessionMode, getSessionMode, sessionIdsOf,
  buildModePrompt, sessionModeReport,
} from '../lib/mode-state.js'
import {
  STYLE_LEDGER_PATH, readStyleLedgerRows, stageStyleVersion, setStyleStatus, resolveStyle,
  styleLedgerReport,
} from '../lib/mode-style.js'
import { readModeContext, resolveReadableCards } from '../lib/mode-read.js'
import { collectModeCorpus, exportModeCorpus, formatModeCorpusReport } from '../lib/mode-corpus.js'
import { loadCards, rankCards, recall, markUsed } from '../lib/retrieve.js'
import { ensureVectorIndex, recallVector, recallSmart, vectorVariantId, shutdownVectorWorker } from '../lib/vector-index.js'
import { dryRunRecall, readLibrary, readLibraryOverview, readLibraryCard, readLibraryMap } from '../lib/studio.js'
import {
  buildAutoRecallContext, buildAutoRecallContextSmart, buildSessionOverview, installAutoHooks,
} from '../lib/routine.js'
import { addJournalEntry, listJournalDays } from '../lib/capture.js'
import { recordRecallShadow, recordUseShadow } from '../lib/activation-shadow.js'
import { recordEvidenceShadow } from '../lib/evidence-shadow.js'
import { vectorDepsAvailable } from './_vector-env.mjs'

const roots = []
const VEC_READY = vectorDepsAvailable()
let passed = 0
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mode2-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
const log = (s) => console.log('  ✓ ' + s)
async function ok(name, fn) {
  try { await fn(); passed += 1; log(name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}
function addCard(root, kind, id, title, body, { clues = [], topic = '用户', weight = 3, extra = '', exempt = 'none' } = {}) {
  const rel = kind === 'knowledge' ? `knowledge/entries/${id}.md` : `anchors/${id}.md`
  const lines = ['---', `id: ${id}`, `title: ${title}`, `weight: ${weight}`, `topic: ${topic}`, `clues: ${JSON.stringify(clues)}`, 'status: active', `exempt: ${exempt}`, ...(extra ? [extra] : []), '---', '', body, '']
  writeNewFile(root, rel, lines.join('\n'))
  return rel
}
function cardBytes(root) {
  const map = new Map()
  for (const sub of ['anchors', 'knowledge/entries']) {
    const abs = path.join(root, sub)
    if (!fs.existsSync(abs)) continue
    for (const name of fs.readdirSync(abs)) {
      const p = path.join(abs, name)
      if (fs.statSync(p).isFile()) map.set(`${sub}/${name}`, fs.readFileSync(p))
    }
  }
  return map
}
function sameBytes(a, b) {
  assert.equal(a.size, b.size)
  for (const [k, v] of a) assert.equal(Buffer.compare(v, b.get(k)), 0, `卡片文件被改：${k}`)
}
function seed(root) {
  addCard(root, 'anchor', 'card-c', '陪伴海边蛋糕', '原文陪伴卡：今晚在海边分一块小蛋糕，风很轻。', { clues: ['海边', '晚风', '蛋糕'], topic: '重要时刻' })
  addCard(root, 'anchor', 'card-w', '工作部署回归', '原文工作卡：上线部署前先跑回归测试，检查清单再发布。', { clues: ['部署', '发布', '回归'], topic: '工作' })
  addCard(root, 'knowledge', 'know-w', '知识发布检查', '原文知识卡：发布前核对版本号并备份数据库。', { clues: ['发布', '备份'], topic: '知识', extra: 'section: 代码工程' })
  addCard(root, 'anchor', 'card-s', '共享身份卡', '原文共享卡：我是小满，陪林晓把日子过好，工作也认真。', { clues: ['小满', '海边', '晚风'], topic: '人格' })
  addCard(root, 'anchor', 'card-u', '未分类卡', '未分类原文：海边部署都要小心。', { clues: ['海边', '部署'], topic: '未分主题' })
  assignModeClassifications(root, [
    { id: 'card-c', bucket: 'companion' },
    { id: 'card-w', bucket: 'work' },
    { id: 'know-w', bucket: 'work' },
    { id: 'card-s', bucket: 'shared' },
  ], { batchId: 'mode2-batch-1', now: new Date('2027-01-01T11:20:00+08:00'), confirmedBy: '测试', requireAllCards: false })
}
function cfgBase(root, extra = {}) {
  return {
    ...DEFAULT_CONFIG, root, recallEngine: 'keyword', recallTopK: 6, recallClueLimit: 8,
    recallCooldownMinutes: 0, recallExemptQuota: 2, recallTopicQuota: 2, ...extra,
  }
}

try {
  await ok('26.1 会话模式账本：默认陪伴、父子会话继承、显式切模式、会话 ID 兼容提取', () => {
    const root = freshRoot('state')
    const t = new Date('2027-01-01T11:20:00+08:00')
    assert.equal(getSessionMode(root, 's-new'), null)
    const a = ensureSessionMode(root, 's1', { at: t })
    assert.equal(a.mode, 'companion')
    assert.equal(a.source, 'default')
    assert.equal(a.inheritedFrom, null)
    assert.equal(a.created, true)
    const rows1 = readJsonl(root, SESSION_MODE_PATH)
    assert.equal(rows1.length, 1)
    const w = setSessionMode(root, 's2', 'work', { at: t, reason: '用户点工作模式' })
    assert.equal(w.mode, 'work')
    setSessionMode(root, 's-parent', 'work', { at: t, note: '父会话是工作' })
    const inherited = ensureSessionMode(root, 's3', { parentSessionId: 's-parent', at: t })
    assert.equal(inherited.mode, 'work')
    assert.equal(inherited.source, 'inherit')
    assert.equal(inherited.inheritedFrom, 's-parent')
    // ensure 不会覆盖显式设置；重复 ensure 幂等不追加
    setSessionMode(root, 's3', 'work', { at: t })
    const again = ensureSessionMode(root, 's3', { at: t })
    assert.equal(again.mode, 'work')
    const rows2 = readJsonl(root, SESSION_MODE_PATH)
    assert.equal(rows2.length, 5)
    assert.equal(getSessionMode(root, 's3').mode, 'work')
    assert.deepEqual(sessionIdsOf({ id: 'agent-9', sessionId: 'sess-x', session: { id: 'sess-y', header: { id: 'sess-z', parentSessionId: 'parent-1' } } }), { sessionId: 'agent-9', parentSessionId: 'parent-1' })
    assert.deepEqual(sessionIdsOf({ session: { header: { id: 'h-id' } } }), { sessionId: '', parentSessionId: '' })
    assert.deepEqual(sessionIdsOf({ id: 'agent-2', session: { header: { parentSession: { id: 'p-obj' } } } }), { sessionId: 'agent-2', parentSessionId: 'p-obj' })
    assert.match(buildModePrompt('companion'), /陪伴模式/)
    assert.match(buildModePrompt('companion'), /不列点|别列点|不列提纲|别写成条条框框/)
    assert.match(buildModePrompt('work'), /工作模式/)
    assert.match(buildModePrompt('work'), /严谨/)
    assert.doesNotMatch(buildModePrompt('companion'), /严谨周全/)
    assert.equal(sessionModeReport(root).sessions.length >= 3, true)
  })

  await ok('26.2 归属过滤：陪伴不读工作/未分类；工作读工作+共享+陪伴+未分类（单向不泄）；共享原文兜底有标记', () => {
    const root = freshRoot('filter')
    seed(root)
    const before = cardBytes(root)
    const cfg = cfgBase(root, { recallTopK: 5 })
    const comp = rankCards(root, { text: '部署 发布 回归 检查清单', cfg, now: new Date(), mode: 'companion', diagnostics: true })
    assert.equal(comp.activeCount, 2) // card-c + card-s
    assert.equal(comp.matchedCount, 0, '工作卡的关键词不能命中陪伴模式')
    assert.equal(comp.top.length, 0)
    assert.ok(!JSON.stringify(comp).includes('card-w') && !JSON.stringify(comp).includes('card-u'))
    const work = rankCards(root, { text: '部署 发布 回归 检查清单 海边', cfg, now: new Date(), mode: 'work', diagnostics: true })
    assert.equal(work.activeCount, 5)
    assert.ok(work.top.some((x) => x.card.id === 'card-w'))
    assert.ok(work.top.some((x) => x.card.id === 'know-w'))
    assert.ok(work.top.some((x) => x.card.id === 'card-u'), '未分类在工作模式可见')
    // 单向允许：工作模式可以读陪伴卡
    const workOnComp = rankCards(root, { text: '海边 晚风 蛋糕', cfg, now: new Date(), mode: 'work', diagnostics: true })
    assert.ok(workOnComp.top.some((x) => x.card.id === 'card-c'))
    // 陪伴模式：陪伴+共享可读；共享无已批准文风 → 原文兜底并显式标记
    const compOnComp = rankCards(root, { text: '海边 晚风 蛋糕 小满', cfg, now: new Date(), mode: 'companion', diagnostics: true })
    assert.ok(compOnComp.top.some((x) => x.card.id === 'card-c'))
    const shared = compOnComp.top.find((x) => x.card.id === 'card-s')
    assert.ok(shared)
    assert.equal(shared.card.body, '原文共享卡：我是小满，陪林晓把日子过好，工作也认真。')
    assert.equal(shared.card.styleStatus, 'original')
    assert.equal(shared.card.styleFallback, true)
    assert.ok(/原文兜底/.test(shared.card.styleNote))
    assert.equal(compOnComp.mode, 'companion')
    // 无 mode 旧口径：全读，不加模式字段
    const legacy = rankCards(root, { text: '海边 晚风 蛋糕', cfg, now: new Date(), diagnostics: true })
    assert.equal(legacy.activeCount, 5)
    assert.equal('mode' in legacy, false)
    assert.equal(legacy.top.some((x) => 'styleStatus' in x.card), false)
    // 归属账空/不存在也不能放行：模式明确时按“未分类”处理，陪伴/共享侧读不到
    const root2 = freshRoot('noledger')
    addCard(root2, 'anchor', 'a', '测试卡', '测试正文', { clues: ['测试'] })
    const bare = rankCards(root2, { text: '测试', cfg: cfgBase(root2), now: new Date(), mode: 'companion', diagnostics: true })
    assert.equal(bare.modeFilterOff, false)
    assert.equal(bare.mode, 'companion')
    assert.equal(bare.activeCount, 0)
    assert.equal(bare.top.length, 0)
    // 未分类卡仅在显式工作模式可读；没有 mode 的旧调用仍全读
    const bareWork = rankCards(root2, { text: '测试', cfg: cfgBase(root2), now: new Date(), mode: 'work', diagnostics: true })
    assert.equal(bareWork.activeCount, 1)
    assert.equal(bareWork.top[0].card.id, 'a')
    const bareLegacy = rankCards(root2, { text: '测试', cfg: cfgBase(root2), now: new Date(), diagnostics: true })
    assert.equal(bareLegacy.activeCount, 1)
    sameBytes(before, cardBytes(root))
  })

  await ok('26.3 文风版本：草稿不生效；双模式取各自生效文风；原文/ID/归属不变；撤回/原文变更回退原文', () => {
    const root = freshRoot('style')
    seed(root)
    const before = cardBytes(root)
    const ledgerBefore = fs.readFileSync(path.join(root, 'modes', 'attribution.jsonl'))
    const cfg = cfgBase(root, { recallTopK: 5 })
    let shared = loadCards(root).cards.find((c) => c.id === 'card-s')
    const rawBody = shared.body
    const t = new Date('2027-01-01T11:25:00+08:00')
    // 草稿：不生效
    const d1 = stageStyleVersion(root, shared, { mode: 'companion', title: '我的样子·陪着你', body: '我是你的小满呀，想陪你一起把海边的小日子过好。', now: t })
    assert.equal(d1.row.status, 'draft')
    let comp = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'companion', diagnostics: true })
    assert.equal(comp.top.find((x) => x.card.id === 'card-s').card.body, rawBody)
    assert.equal(comp.top.find((x) => x.card.id === 'card-s').card.styleFallback, true)
    // 草稿必须带卡片对象核对原文指纹才能生效；版本不匹配拒绝
    assert.throws(() => setStyleStatus(root, { cardId: 'card-s', mode: 'companion', status: 'applied' }), /必须提供对应卡片对象/)
    assert.throws(() => setStyleStatus(root, { cardId: 'card-s', mode: 'companion', status: 'applied', card: shared, expectStyleVersion: 99 }), /期望 99/)
    // 陪伴文风生效
    setStyleStatus(root, { cardId: 'card-s', mode: 'companion', status: 'applied', card: shared, now: new Date(t.getTime() + 1000), reason: '测试批准' })
    comp = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'companion', diagnostics: true })
    const sc = comp.top.find((x) => x.card.id === 'card-s')
    assert.equal(sc.card.id, 'card-s')
    assert.equal(sc.card.title, '我的样子·陪着你')
    assert.match(sc.card.body, /想陪你/)
    assert.equal(sc.card.styleStatus, 'applied')
    assert.equal(sc.card.styleFallback, false)
    assert.equal(sc.card.modeBucket, 'shared')
    // 工作侧还没生效文风 → 仍是原文兜底；原文未变
    let work = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'work', diagnostics: true })
    const sw = work.top.find((x) => x.card.id === 'card-s')
    assert.equal(sw.card.body, rawBody)
    assert.equal(sw.card.styleFallback, true)
    assert.equal(loadCards(root).cards.find((c) => c.id === 'card-s').body, rawBody)
    // 工作文风：独立登记、独立生效，同一 id；陪伴侧仍取陪伴文风
    const d2 = stageStyleVersion(root, shared, { mode: 'work', title: '共享身份卡', body: '共享事实：小满是林晓的长期协作伙伴，认真可靠。', now: new Date(t.getTime() + 2000) })
    assert.equal(d2.row.styleVersion, 1)
    setStyleStatus(root, { cardId: 'card-s', mode: 'work', status: 'applied', card: shared, now: new Date(t.getTime() + 3000) })
    work = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'work', diagnostics: true })
    assert.equal(work.top.find((x) => x.card.id === 'card-s').card.title, '共享身份卡')
    assert.match(work.top.find((x) => x.card.id === 'card-s').card.body, /长期协作伙伴/)
    comp = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'companion', diagnostics: true })
    assert.match(comp.top.find((x) => x.card.id === 'card-s').card.body, /想陪你/)
    // 文风账只追加不改原文/归属账
    sameBytes(before, cardBytes(root))
    assert.equal(Buffer.compare(ledgerBefore, fs.readFileSync(path.join(root, 'modes', 'attribution.jsonl'))), 0)
    const rowsBefore = readStyleLedgerRows(root).length
    assert.equal(rowsBefore, 4)
    // 撤回陪伴文风 → 陪伴侧回原文兜底；原文/ID保留；撤回后不能直接复活，要新版本
    setStyleStatus(root, { cardId: 'card-s', mode: 'companion', status: 'revoked', reason: '测试撤回' })
    comp = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'companion', diagnostics: true })
    assert.equal(comp.top.find((x) => x.card.id === 'card-s').card.body, rawBody)
    assert.equal(comp.top.find((x) => x.card.id === 'card-s').card.styleFallback, true)
    assert.throws(() => setStyleStatus(root, { cardId: 'card-s', mode: 'companion', status: 'applied', card: shared }), /只有最新草稿能生效|已撤回/)
    // 工作文风生效后原文被改：指纹失效，不能再用旧工作稿；fallback 原文，账本只读告警
    const sharedPath = path.join(root, 'anchors', 'card-s.md')
    const changed = fs.readFileSync(sharedPath, 'utf8').replace('原文共享卡：', '原文共享卡（改）：')
    fs.writeFileSync(sharedPath, changed, 'utf8')
    const sharedChanged = loadCards(root).cards.find((c) => c.id === 'card-s')
    work = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'work', diagnostics: true })
    const staleCard = work.top.find((x) => x.card.id === 'card-s')
    assert.match(staleCard.card.body, /原文共享卡（改）/)
    assert.equal(staleCard.card.styleStatus, 'stale')
    assert.equal(staleCard.card.styleFallback, true)
    const res = resolveStyle(root, sharedChanged, 'work')
    assert.equal(res.applied, false)
    const row = res.latest
    assert.ok(row)
    assert.equal(res.status, 'stale')
    assert.ok(styleLedgerReport(root).latest.some((r) => r.cardId === 'card-s' && r.mode === 'work' && r.status === 'applied'))
    // 给新原文登记新版工作文风 → 新版本可生效；旧稿不复活
    const n = stageStyleVersion(root, sharedChanged, { mode: 'work', body: '新版工作文风：协作事实已更新。', now: new Date(t.getTime() + 4000) })
    assert.equal(n.row.styleVersion, 2)
    setStyleStatus(root, { cardId: 'card-s', mode: 'work', status: 'applied', card: sharedChanged, now: new Date(t.getTime() + 5000) })
    work = rankCards(root, { text: '小满 海边 晚风', cfg, now: new Date(), mode: 'work', diagnostics: true })
    assert.match(work.top.find((x) => x.card.id === 'card-s').card.body, /新版工作文风/)
    assert.equal(styleLedgerReport(root).counts.applied >= 1, true)
  })

  await ok('26.4 关键词 top-k 不被挤占：先按模式过滤再抽词/算分/配额，工作卡再多也挤不掉陪伴卡', () => {
    const root = freshRoot('topk-keyword')
    for (let i = 0; i < 6; i++) addCard(root, 'anchor', `w${i}`, `工作部署高权重${i}`, `工作部署发布回归细则${i}`, { clues: ['部署', '发布', '回归', ...(i < 2 ? ['上线清单'] : [])], weight: 5, topic: '工作' })
    for (let i = 0; i < 2; i++) addCard(root, 'anchor', `c${i}`, `陪伴蛋糕${i}`, `陪伴卡也提到部署发布但主要是今晚蛋糕${i}`, { clues: ['部署', '发布'], weight: 2, topic: '日常' })
    addCard(root, 'anchor', 'u0', '未分类部署', '未分类也写部署', { clues: ['部署'], weight: 5 })
    assignModeClassifications(root, [
      ...Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, bucket: 'work' })),
      { id: 'c0', bucket: 'companion' }, { id: 'c1', bucket: 'companion' },
    ], { batchId: 'b-topk', now: new Date(), confirmedBy: '测试', requireAllCards: false })
    const cfg = cfgBase(root, { recallTopK: 2, recallMinRelevance: 0.01 })
    const r = rankCards(root, { text: '部署 发布', cfg, now: new Date(), mode: 'companion', requireClues: true, quotas: true, diagnostics: true })
    assert.equal(r.activeCount, 2)
    assert.equal(r.matchedCount, 2)
    assert.equal(r.top.length, 2)
    assert.deepEqual(r.top.map((x) => x.card.id).sort(), ['c0', 'c1'])
    assert.ok(!r.top.some((x) => x.card.id.startsWith('w') || x.card.id === 'u0'))
    // 工作模式仍能取到工作卡
    const rw = rankCards(root, { text: '上线清单', cfg, now: new Date(), mode: 'work', requireClues: true, quotas: true, diagnostics: true })
    assert.equal(rw.top.length, 2)
    assert.deepEqual(rw.top.map((x) => x.card.id).sort(), ['w0', 'w1'])
    // 陪伴模式下同一句工作专属词完全看不到工作卡
    const rcWorkOnly = rankCards(root, { text: '上线清单', cfg, now: new Date(), mode: 'companion', requireClues: true, quotas: true, diagnostics: true })
    assert.equal(rcWorkOnly.top.length, 0)
  })

  await ok('26.5 studio 读取与 dryRunRecall 透传模式：库/概览/卡片/回忆台均不泄露工作卡；预演只读', async () => {
    const root = freshRoot('studio')
    seed(root)
    const cfg = cfgBase(root, { recallTopK: 3, recallMinRelevance: 0.01 })
    const comp = readLibrary(root, cfg, { mode: 'companion' })
    assert.deepEqual(comp.cards.map((c) => c.id).sort(), ['card-c', 'card-s'])
    assert.equal(comp.mode, 'companion')
    const w = readLibrary(root, cfg, { mode: 'work' })
    assert.ok(w.cards.some((c) => c.id === 'card-w'))
    const ov = readLibraryOverview(root, cfg, { mode: 'companion' })
    assert.equal(ov.counts.total, 2)
    assert.ok(!JSON.stringify(ov).includes('工作部署回归'))
    assert.ok(JSON.stringify(ov).includes('陪伴海边蛋糕'))
    assert.throws(() => readLibraryCard(root, cfg, 'card-w', { mode: 'companion' }), /没有找到/)
    const wc = readLibraryCard(root, cfg, 'card-w', { mode: 'work' })
    assert.equal(wc.card.id, 'card-w')
    const map = readLibraryMap(root, cfg, { mode: 'companion' })
    assert.ok(!JSON.stringify(map).includes('工作部署回归'))
    const usagePath = path.join(root, 'usage', 'usage.json')
    const usageBefore = fs.existsSync(usagePath) ? fs.readFileSync(usagePath, 'utf8') : null
    const dry = await dryRunRecall(root, cfg, { text: '部署 发布 回归 检查清单', now: new Date(), mode: 'companion' })
    assert.equal(dry.mode, 'companion')
    assert.equal(dry.top.length, 0)
    assert.ok(!JSON.stringify(dry).includes('工作部署回归'))
    const dryW = await dryRunRecall(root, cfg, { text: '部署 发布 回归 检查清单', now: new Date(), mode: 'work' })
    assert.ok(dryW.top.some((x) => x.card.id === 'card-w'))
    assert.equal(fs.existsSync(usagePath) ? fs.readFileSync(usagePath, 'utf8') : null, usageBefore)
  })

  if (VEC_READY) await ok('26.6 向量模式：陪伴工作语义不串、共享两套文风各取各的向量、变体与原文键并存、top-k不被挤占', async () => {
    const root = freshRoot('vector')
    addCard(root, 'anchor', 'cw', '北极冰海鲸鱼记录', '工作资料：北冰洋科考记录里有一头座头鲸跃出冰冷海面，用于项目档案。', { clues: ['鲸鱼', '科考'], topic: '工作', weight: 5 })
    addCard(root, 'anchor', 'cc', '海边小蛋糕', '那天晚上我们在海边小摊分了一块奶油蛋糕，晚风很甜。', { clues: ['蛋糕', '晚风'], topic: '重要时刻', weight: 3 })
    addCard(root, 'anchor', 'cs', '共享身份卡', '原文共享：小满陪林晓过日子也一起工作。', { clues: ['小满'], topic: '人格' })
    for (let i = 0; i < 4; i++) addCard(root, 'anchor', `ww${i}`, `工作发布流程${i}`, `发布部署前必须跑完回归测试并写检查清单${i}`, { clues: ['部署', '发布', '回归'], weight: 5, topic: '工作' })
    assignModeClassifications(root, [
      { id: 'cw', bucket: 'work' }, { id: 'cc', bucket: 'companion' }, { id: 'cs', bucket: 'shared' },
      ...Array.from({ length: 4 }, (_, i) => ({ id: `ww${i}`, bucket: 'work' })),
    ], { batchId: 'b-vec', now: new Date(), confirmedBy: '测试', requireAllCards: false })
    let cards = loadCards(root).cards
    const byId = (id) => cards.find((c) => c.id === id)
    // 共享卡登记并生效两侧文风：陪伴侧像聊天，工作侧像协作说明
    stageStyleVersion(root, byId('cs'), { mode: 'companion', title: '小满在这里', body: '我是林晓的小满，想和他窝在一起分蛋糕，也把每天的小日子过得甜甜的。' })
    setStyleStatus(root, { cardId: 'cs', mode: 'companion', status: 'applied', card: byId('cs') })
    stageStyleVersion(root, byId('cs'), { mode: 'work', title: '共享身份卡（工作）', body: '小满是林晓的长期协作伙伴，负责工程核对、部署检查与回归验证。' })
    setStyleStatus(root, { cardId: 'cs', mode: 'work', status: 'applied', card: byId('cs') })
    // 文风稿只能给共享卡（或本侧卡）；陪伴卡不能另造工作文风稿，且拒绝时不写账本
    const styleRowsBefore = readStyleLedgerRows(root).length
    assert.throws(() => stageStyleVersion(root, byId('cc'), { mode: 'work', title: '草稿不该进缓存', body: '未批准草稿正文不应参与检索。' }), /不允许登记 work 文风稿/)
    assert.equal(readStyleLedgerRows(root).length, styleRowsBefore)
    const cfg = cfgBase(root, { recallEngine: 'vector', recallTopK: 2, recallMinRelevance: 0.2 })
    const now = new Date('2027-01-01T11:35:00+08:00')
    const idx = await ensureVectorIndex(root, cfg)
    assert.ok(idx.vectors.has('cs') && idx.vectors.has('cs::companion') && idx.vectors.has('cs::work'))
    assert.equal(idx.vectors.has(vectorVariantId('cc', 'work')), false, '未生效草稿不应成为向量变体')
    assert.equal(idx.vectors.size, 9) // 7 原卡 + 2 个生效变体
    // 陪伴：工作卡独特语义（鲸鱼跃出冰海）不出现，activeCount 只算陪伴+共享
    const comp = await recallVector(root, { text: '北冰洋座头鲸跃出冰冷海面科考', cfg, topK: 2, now, mode: 'companion', diagnostics: true })
    assert.equal(comp.activeCount, 2)
    assert.ok(!comp.top.some((x) => x.card.id === 'cw' || x.card.id.startsWith('ww')))
    const csComp = await recallVector(root, { text: '林晓的小满想窝在一起分蛋糕过甜甜的小日子', cfg, topK: 2, now, mode: 'companion', diagnostics: true })
    assert.equal(csComp.top[0]?.card.id, 'cs')
    assert.match(csComp.top[0].card.body, /窝在一起分蛋糕/)
    assert.equal(csComp.top[0].card.styleStatus, 'applied')
    // 工作：同一 id 取工作文风与工作向量；工作模式能召回工作卡
    const work = await recallVector(root, { text: '北冰洋座头鲸跃出冰冷海面科考档案', cfg, topK: 2, now, mode: 'work', diagnostics: true })
    assert.equal(work.activeCount, 7)
    assert.equal(work.top[0].card.id, 'cw')
    const workOnCs = await recallVector(root, { text: '长期协作伙伴负责工程核对部署检查回归验证', cfg, topK: 2, now, mode: 'work', diagnostics: true })
    assert.ok(workOnCs.top.some((x) => x.card.id === 'cs'))
    const scWork = workOnCs.top.find((x) => x.card.id === 'cs')
    assert.match(scWork.card.body, /长期协作伙伴/)
    // 陪伴侧同一 id 仍是陪伴文风，不串
    const compAgain = await recallVector(root, { text: '林晓的小满想窝在一起分蛋糕过甜甜的小日子', cfg, topK: 2, now, mode: 'companion', diagnostics: true })
    assert.match(compAgain.top[0].card.body, /窝在一起分蛋糕/)
    // 陪伴 top-k=2 不被四个高权重工作卡挤占（工作卡不参与打分）
    const workQuery = await recallVector(root, { text: '发布部署前必须跑完回归测试并写检查清单', cfg, topK: 2, now, mode: 'companion', diagnostics: true })
    assert.ok(!workQuery.top.some((x) => x.card.id.startsWith('ww') || x.card.id === 'cw'))
    // recallSmart 也透传模式
    const smart = await recallSmart(root, { text: '北冰洋座头鲸跃出冰冷海面科考档案', cfg, topK: 2, now, mode: 'companion' })
    assert.ok(!smart.top.some((x) => x.card.id === 'cw'))
    assert.equal(smart.mode, 'companion')
    // 撤回陪伴文风后：变体从缓存移除，陪伴取原文兜底、原文键仍在
    setStyleStatus(root, { cardId: 'cs', mode: 'companion', status: 'revoked', reason: '测试' })
    const idx2 = await ensureVectorIndex(root, cfg)
    assert.equal(idx2.vectors.has(vectorVariantId('cs', 'companion')), false)
    assert.ok(idx2.vectors.has('cs'))
    assert.ok(idx2.vectors.has(vectorVariantId('cs', 'work')))
    // 共享卡没有生效文风时，陪伴查询仍能靠原文键兜底召回
    const compRaw = await recallVector(root, { text: '小满陪林晓过日子也一起工作', cfg, topK: 2, now, mode: 'companion', diagnostics: true })
    assert.ok(compRaw.top.some((x) => x.card.id === 'cs'))
    assert.equal(compRaw.top.find((x) => x.card.id === 'cs').card.styleFallback, true)
    // 向量预演也只读
    const dry = await dryRunRecall(root, cfg, { text: '北冰洋座头鲸跃出冰冷海面科考档案', now, mode: 'companion' })
    assert.equal(dry.mode, 'companion')
    assert.ok(!JSON.stringify(dry).includes('"cw"'))
    shutdownVectorWorker()
  })
  else log('26.6 向量模式用例跳过：未检测到本地向量依赖（其余双模式后端用例照常运行）')

  await ok('26.7 全通路接线：首轮概览/预召回/影子/系统提示都按会话模式；工具 exec 取会话绑定模式', async () => {
    const root = freshRoot('hooks')
    seed(root)
    const cfg = cfgBase(root, { recallTopK: 5, recallMinRelevance: 0.01, autoRecall: true, autoOrganize: false })
    const now = new Date('2027-01-01T11:40:00+08:00')
    setSessionMode(root, 'sess-w', 'work', { at: now, reason: '测试工作会话' })
    setSessionMode(root, 'sess-c', 'companion', { at: now, reason: '测试陪伴会话' })
    // 首轮速览：陪伴不含工作卡，工作含工作卡+未分类
    const ovC = buildSessionOverview(root, cfg, { mode: 'companion' })
    assert.ok(!ovC.includes('工作部署回归') && !ovC.includes('card-w') && !ovC.includes('未分类卡'))
    assert.ok(ovC.includes('陪伴海边蛋糕'))
    const ovW = buildSessionOverview(root, cfg, { mode: 'work' })
    assert.ok(ovW.includes('工作部署回归') && ovW.includes('未分类卡'))
    // 自动召回上下文：陪伴查询工作词不会注入工作卡；工作查询工作词会注入
    const ac = await buildAutoRecallContextSmart(root, cfg, '部署发布回归检查清单', { now, mode: 'companion' })
    assert.equal(ac, null)
    const aw = await buildAutoRecallContextSmart(root, cfg, '部署发布回归检查清单', { now, mode: 'work' })
    assert.match(aw, /card-w|know-w/)
    assert.match(aw, /工作/)
    // 模式提示：陪伴/工作口吻不同，且模块标识一致
    assert.match(buildModePrompt('companion'), /先接话/)
    assert.match(buildModePrompt('work'), /该列点列点|可列点/)
    // 直接挂钩子：动态 context 按会话模式出提示；pre-step 走模式；影子带 mode
    const sections = []
    const contexts = []
    const handlers = {}
    const disposers = []
    const ctx = {
      systemPrompt: { section: (s) => { sections.push(s); return () => {} }, context: (c) => { contexts.push(c); return () => {} } },
      on: (ev, fn, opts) => { (handlers[ev] ||= []).push({ fn, opts }); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    }
    installAutoHooks(ctx, () => cfg, { clock: () => now })
    const rem = contexts.find((c) => c.name === 'yu-memory-core:auto-reminder')
    assert.ok(rem)
    const promptC = await rem.text({ session: { id: 'sess-c', header: { origin: 'main' } } })
    const promptW = await rem.text({ session: { id: 'sess-w', header: { origin: 'main' } } })
    assert.match(promptC, /陪伴模式/)
    assert.match(promptW, /工作模式/)
    assert.match(promptW, /秘书曦/)
    const pre = handlers['agent/pre-step'][0].fn
    const decisionC = { kind: 'enter', messages: [{ id: 'u1', role: 'user', source: { kind: 'user', form: 'input' }, content: [{ type: 'text', text: '部署 发布 回归 检查清单' }] }] }
    const outC = await pre({ agent: { id: 'sess-c', session: { header: { origin: 'main' } } }, signal: { aborted: false } }, async () => decisionC)
    const outW = await pre({ agent: { id: 'sess-w', session: { header: { origin: 'main' } } }, signal: { aborted: false } }, async () => decisionC)
    const sC = JSON.stringify(outC)
    const sW = JSON.stringify(outW)
    assert.ok(!sC.includes('card-w') && !sC.includes('工作部署回归') && !sC.includes('未分类卡'))
    assert.ok(sW.includes('card-w') || sW.includes('know-w'))
    assert.match(sW, /工作模式/)
    // 首轮速览也按模式：陪伴会话的概览没有工作卡
    assert.ok(!sC.includes('工作部署回归'))
    // 影子：auto 事件记录 mode
    const sh = readJsonl(root, path.join('logs', 'activation-shadow', '2027-01-01.jsonl'))
    const modeSh = sh.filter((x) => x.mode === 'work' || x.mode === 'companion')
    assert.ok(modeSh.some((x) => x.mode === 'companion' && x.agentId === 'sess-c'))
    assert.ok(modeSh.some((x) => x.mode === 'work' && x.agentId === 'sess-w'))
    for (const d of disposers) d()

    // index 工具：exec.agent 绑定模式；companion 不泄露工作卡；work 可召回
    addCard(root, 'anchor', 'ex-c', '陪伴豁免承诺', '陪伴侧豁免卡：答应今晚一起看星星。', { weight: 5, exempt: 'promise', topic: '承诺' })
    addCard(root, 'anchor', 'ex-w', '工作豁免红线', '工作侧豁免卡：上线前必须双人复核。', { weight: 5, exempt: 'redline', topic: '雷点' })
    assignModeClassifications(root, [
      { id: 'ex-c', bucket: 'companion' },
      { id: 'ex-w', bucket: 'work' },
    ], { batchId: 'mode2-batch-2', now: new Date('2027-01-01T11:20:00+08:00'), confirmedBy: '测试', requireAllCards: false })
    const tools = new Map()
    const context2 = []
    const handlers2 = {}
    const ctx2 = {
      tools: { register: (t) => tools.set(t.name, t) },
      systemPrompt: { section: () => () => {}, context: (c) => { context2.push(c); return () => {} } },
      on: (ev, fn) => { (handlers2[ev] ||= []).push({ fn }); return () => {} },
      effect: () => {},
      get: () => undefined,
    }
    const mod = await import('../index.js')
    mod.apply(ctx2, cfg)
    const tool = tools.get('memory_recall')
    const execC = { agent: { id: 'sess-c', session: { header: { origin: 'main' } } } }
    const execW = { agent: { id: 'sess-w', session: { header: { origin: 'main' } } } }
    const tc = await tool.execute({ text: '部署 发布 回归 检查清单', conversationId: 'chat-c' }, execC)
    const tw = await tool.execute({ text: '部署 发布 回归 检查清单', conversationId: 'chat-w' }, execW)
    assert.ok(!tc.text.includes('card-w') && !tc.text.includes('工作部署回归'))
    assert.ok(tw.text.includes('card-w') || tw.text.includes('工作部署回归'))
    assert.match(tc.text, /陪伴/)
    assert.match(tw.text, /工作/)
    // memory_mark_used 也按会话模式记 mode（用到账/用到影子）
    const mu = tools.get('memory_mark_used')
    const rC = await mu.execute({ cardId: 'card-c', conversationId: 'chat-c' }, execC)
    assert.match(rC.text, /已记/)
    const usageC = JSON.parse(fs.readFileSync(path.join(root, 'usage', 'usage.json'), 'utf8'))
    assert.ok(usageC.cards['card-c'].usedIn.includes('chat-c'))
    assert.ok(usageC.cards['card-c'].usedIn.includes('sess-c') || usageC.cards['card-c'].usedIn.includes('chat-c'))
    const rBad = await mu.execute({ cardId: 'card-w', conversationId: 'chat-c' }, execC)
    assert.match(rBad.text, /读不到/)
    const usageAfterBad = JSON.parse(fs.readFileSync(path.join(root, 'usage', 'usage.json'), 'utf8'))
    assert.equal(usageAfterBad.cards['card-w']?.used || 0, 0)
    // memory_weights / memory_exempt_list 也按会话模式只列可读卡
    const wt = tools.get('memory_weights')
    const owC = await wt.execute({}, execC)
    const owW = await wt.execute({}, execW)
    assert.ok(!owC.text.includes('card-w') && !owC.text.includes('工作部署回归') && !owC.text.includes('ex-w'))
    assert.ok(owC.text.includes('card-c') && owC.text.includes('ex-c') && owC.text.includes('card-s'))
    assert.ok(owW.text.includes('card-w') && owW.text.includes('ex-w'))
    const el = tools.get('memory_exempt_list')
    const oeC = await el.execute({}, execC)
    const oeW = await el.execute({}, execW)
    assert.ok(oeC.text.includes('ex-c') && !oeC.text.includes('ex-w') && !oeC.text.includes('工作豁免红线'))
    assert.ok(oeW.text.includes('ex-w') && oeW.text.includes('ex-c'))
    // 用到影子用工具默认“现在”落日期分片：按当天日期读，避免测试写死日期随真实时钟过期
    const nowD = new Date()
    const p2 = (n) => String(n).padStart(2, '0')
    const shadowDay = `${nowD.getFullYear()}-${p2(nowD.getMonth() + 1)}-${p2(nowD.getDate())}`
    const sh2 = readJsonl(root, path.join('logs', 'activation-shadow', `${shadowDay}.jsonl`))
    assert.ok(sh2.some((x) => x.type === 'use' && x.cardId === 'card-c' && x.mode === 'companion' && x.conversationId === 'chat-c'))
    // memory_journal 也按会话模式记 mode
    const mj = tools.get('memory_journal')
    const jr = await mj.execute({ eventId: 'ev-j-c', text: '陪伴会话的小记录', source: 'chat' }, execC)
    assert.match(jr.text, /已写入小账本/)
    const jt = fs.readFileSync(path.join(root, 'journal', `${shadowDay}.md`), 'utf8')
    assert.match(jt, /\[mode:companion\] 陪伴会话的小记录/)
  })

  await ok('26.8 语料导出：只导有 mode 的事件；未知/旧未标全排除；原卡与账本不动；支持 companion/work/all', () => {
    const root = freshRoot('corpus')
    seed(root)
    const before = cardBytes(root)
    const attributionBefore = fs.readFileSync(path.join(root, 'modes', 'attribution.jsonl'))
    const t = new Date('2027-01-01T11:45:00+08:00')
    addJournalEntry(root, { eventId: 'j-c', text: '陪伴今天聊到双模式很开心', source: 'chat', at: t.toISOString(), mode: 'companion' })
    addJournalEntry(root, { eventId: 'j-w', text: '工作今天验收阶段2', source: 'chat', at: t.toISOString(), mode: 'work' })
    addJournalEntry(root, { eventId: 'j-o', text: '旧日记没有模式标签', source: 'chat', at: t.toISOString() })
    // 人为补一条旧格式行（没有 mode）
    fs.appendFileSync(path.join(root, 'journal', '2027-01-01.md'), '- 12:00 [source:chat] [eventId:j-legacy] 旧格式未标模式\n', 'utf8')
    assert.ok(listJournalDays(root).includes('2027-01-01'))
    recordRecallShadow(root, { source: 'auto', agentId: 'a-c', query: '海边', r: { engine: 'keyword', topK: 5, top: [{ card: { id: 'card-c', styleStatus: 'applied', styleFallback: false } }], counts: { selected: 1 } }, now: t, mode: 'companion' })
    recordRecallShadow(root, { source: 'auto', agentId: 'a-w', query: '部署', r: { engine: 'keyword', topK: 5, top: [], counts: { selected: 0 } }, now: t, mode: 'work' })
    recordRecallShadow(root, { source: 'auto', agentId: 'a-o', query: '旧影子', r: { engine: 'keyword', topK: 5, top: [], counts: { selected: 0 } }, now: t })
    recordUseShadow(root, { cardId: 'card-c', conversationId: 'c1', now: t, mode: 'companion' })
    recordUseShadow(root, { cardId: 'card-w', conversationId: 'c2', now: t, mode: 'work' })
    recordEvidenceShadow(root, { source: 'auto', agentId: 'a-c', query: '海边', r: { engine: 'vector', top: [], vector: { bestSimilarity: 0.8 }, diagnostics: { counts: {} } }, now: t, mode: 'companion' })
    const all = collectModeCorpus(root, { modes: ['companion', 'work'] })
    assert.ok(all.rows.some((e) => e.type === 'journal' && e.eventId === 'j-c' && e.mode === 'companion'))
    assert.ok(!all.rows.some((e) => e.eventId === 'j-o' || e.eventId === 'j-legacy'), '旧未标日记不进入语料')
    assert.ok(all.excluded.journal_unlabeled >= 2)
    assert.equal(all.rows.every((e) => e.mode === 'companion' || e.mode === 'work'), true)
    // 召回影子：只有带 mode 的事件进，且带 styleStatus/styleFallback 元数据
    const sr = all.rows.filter((e) => e.type === 'recall')
    assert.ok(sr.every((e) => e.mode && e.mode !== 'shared'))
    assert.ok(sr.some((e) => e.mode === 'companion' && e.injected.some((c) => c.id === 'card-c')))
    // 导出陪伴：只含 companion；文件落盘、manifest计数一致
    const comp = exportModeCorpus(root, { modes: ['companion'], now: t })
    assert.equal(comp.counts.total, comp.manifest.counts.total)
    assert.ok(comp.counts.total > 0)
    const compLines = fs.readFileSync(path.join(root, comp.outDir, 'corpus.jsonl'), 'utf8').trim().split(/\r?\n/).map((x) => JSON.parse(x))
    assert.ok(compLines.every((e) => e.mode === 'companion'))
    assert.ok(fs.existsSync(path.join(root, comp.outDir, 'corpus.jsonl')))
    assert.equal(compLines.length, comp.counts.total)
    assert.ok(compLines.some((e) => e.type === 'journal' && e.eventId === 'j-c'))
    assert.ok(!compLines.some((e) => e.eventId === 'j-w'))
    // 导出工作：只含 work
    const work = exportModeCorpus(root, { modes: ['work'], now: t })
    const workLines = fs.readFileSync(path.join(root, work.outDir, 'corpus.jsonl'), 'utf8').trim().split(/\r?\n/).map((x) => JSON.parse(x))
    assert.ok(workLines.every((e) => e.mode === 'work'))
    assert.ok(workLines.some((e) => e.type === 'journal' && e.eventId === 'j-w'))
    assert.ok(!workLines.some((e) => e.eventId === 'j-c'))
    // 导出全部：companion+work，但仍不含未标
    const both = exportModeCorpus(root, { modes: ['companion', 'work'], now: t })
    assert.equal(both.counts.total, all.counts.total)
    const bothLines = fs.readFileSync(path.join(root, both.outDir, 'corpus.jsonl'), 'utf8').trim().split(/\r?\n/).map((x) => JSON.parse(x))
    assert.ok(bothLines.every((e) => e.mode === 'companion' || e.mode === 'work'))
    assert.match(formatModeCorpusReport(both), /陪伴/)
    // 原卡/归属账不动
    sameBytes(before, cardBytes(root))
    assert.equal(Buffer.compare(attributionBefore, fs.readFileSync(path.join(root, 'modes', 'attribution.jsonl'))), 0)
  })

  await ok('26.9 故障口径：归属账坏时陪伴/工作都 fail-closed 不泄露；文风账坏只原文兜底；旧无 mode 路径不读账', () => {
    const root = freshRoot('corrupt')
    seed(root)
    const cfg = cfgBase(root, { recallTopK: 5 })
    // 文风账坏：归属仍好；原文兜底 + styleError；不会抛
    fs.mkdirSync(path.join(root, 'modes'), { recursive: true })
    fs.writeFileSync(path.join(root, 'modes', 'style-versions.jsonl'), '{bad json\n', 'utf8')
    const r = rankCards(root, { text: '海边 晚风 蛋糕 小满', cfg, now: new Date(), mode: 'companion', diagnostics: true })
    assert.ok(r.top.some((x) => x.card.id === 'card-s'))
    const s = r.top.find((x) => x.card.id === 'card-s').card
    assert.equal(s.styleStatus, 'fallback')
    assert.equal(s.styleFallback, true)
    // 归属账坏：任何带 mode 的读路径都抛错（宁可无记忆，不把工作卡漏给陪伴）
    fs.writeFileSync(path.join(root, 'modes', 'attribution.jsonl'), 'not-json\n', 'utf8')
    assert.throws(() => resolveReadableCards(root, loadCards(root).cards, { mode: 'companion' }), /不是合法 JSON|归属账/)
    assert.throws(() => rankCards(root, { text: '部署 发布', cfg, now: new Date(), mode: 'companion' }), /不是合法 JSON|归属账/)
    assert.throws(() => readLibrary(root, cfg, { mode: 'companion' }), /不是合法 JSON|归属账/)
    // 无 mode 的旧路径不读归属账，旧行为不受影响
    const legacy = rankCards(root, { text: '海边 晚风 蛋糕 小满', cfg, now: new Date() })
    assert.ok(legacy.top.some((x) => x.card.id === 'card-s'))
    // 钩子：归属账坏时首轮速览安全返回 null，不注入工作卡；预召回也不泄露
    const ov = buildSessionOverview(root, cfg, { mode: 'companion' })
    assert.equal(ov, null)
    // 共享/工作卡文风账坏时工作侧也原文兜底
    const w = (() => { try { return rankCards(root, { text: '部署 发布 发布检查', cfg, now: new Date(), mode: 'work' }) } catch { return null } })()
    assert.equal(w, null)
  })
} finally {
  shutdownVectorWorker()
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch {} }
}
console.log(`  ✓ Step 26 双模式后端测试全过（${passed} 组）`)

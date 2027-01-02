// Step 9 召回质量自测：停用词/单字过滤、子串合并、IDF 相关度、相关度优先排序、配额/冷却/阈值、指代词扩展、精简注入
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, writeNewFile } from '../lib/boundary.js'
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/contract.js'
import {
  extractClues, isStopTerm, matchCards, rankCards, recall, loadUsage, expandTaskClues,
} from '../lib/retrieve.js'
import { CONFIG_META, effectiveConfig, setConfigOverride } from '../lib/configpanel.js'
import { buildAutoRecallContext, buildSessionOverview, installAutoHooks, FOLLOWUP_RE } from '../lib/routine.js'
import { addPending } from '../lib/pending.js'
import { assignAllCardsMode } from './_mode-fixture.mjs'

let passed = 0
function ok(name, fn) {
  try { fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step9-'))
  ensureRoot(root)
  return fn(root)
}

function anchorMd({ id, title, weight = 3, tone = '', topic = '', scene = '', clues = [], exempt = 'none', status = 'active', createdAt = '2026-12-19T20:00:00+08:00', body = '正文' }) {
  return [
    '---',
    `id: ${JSON.stringify(id)}`,
    `title: ${JSON.stringify(title)}`,
    `weight: ${weight}`,
    `tone: ${JSON.stringify(tone)}`,
    `topic: ${JSON.stringify(topic)}`,
    `scene: ${JSON.stringify(scene)}`,
    `clues: ${JSON.stringify(clues)}`,
    `createdAt: ${JSON.stringify(createdAt)}`,
    `status: ${status}`,
    `exempt: ${JSON.stringify(exempt)}`,
    '---',
    '',
    body,
    '',
  ].join('\n')
}
function addAnchor(root, spec) {
  writeNewFile(root, `anchors/${spec.id}.md`, anchorMd(spec))
}

function knowledgeMd({ id, title, weight = 3, topic = '', section = '', tag = '', source = '', useWhen = '', notWhen = '', clues = [], status = 'active', createdAt = '2026-12-19T20:00:00+08:00', body = '正文' }) {
  return [
    '---',
    `id: ${JSON.stringify(id)}`,
    `title: ${JSON.stringify(title)}`,
    `weight: ${weight}`,
    `tone: ""`,
    `topic: ${JSON.stringify(topic)}`,
    `section: ${JSON.stringify(section)}`,
    `tag: ${JSON.stringify(tag)}`,
    `source: ${JSON.stringify(source)}`,
    `useWhen: ${JSON.stringify(useWhen)}`,
    `notWhen: ${JSON.stringify(notWhen)}`,
    `clues: ${JSON.stringify(clues)}`,
    `createdAt: ${JSON.stringify(createdAt)}`,
    `status: ${JSON.stringify(status)}`,
    `exempt: "none"`,
    '---',
    '',
    body,
    '',
  ].join('\n')
}
function addKnowledge(root, spec) {
  writeNewFile(root, `knowledge/entries/${spec.id}.md`, knowledgeMd(spec))
}

ok('9.1 停用词/单字过滤 + 子串合并：泛词与单字不进线索', () => {
  withRoot((root) => {
    assert.equal(isStopTerm('的'), true)
    assert.equal(isStopTerm('觉得'), true)
    assert.equal(isStopTerm('a'), true)
    assert.equal(isStopTerm('鱼'), true)
    assert.equal(isStopTerm('鲸鳍'), false)
    const a = extractClues(root, { clues: ['的', '了', '这个', '记忆', '记忆核心', '鱼', '猫', '自动化', '自动'] })
    assert.deepEqual(a, ['记忆核心', '自动化'])
    const b = extractClues(root, { text: '的 了 是 在 我 你 这个 那个' })
    assert.deepEqual(b, [])
  })
})

ok('9.2 IDF 加权：稀有词比到处都出现的泛词更有区分度', () => {
  const cards = [
    { id: 'c1', title: '工作记录一', topic: '工作', clues: ['鲸鳍'], body: '普通正文', section: '', tag: '', useWhen: '', scene: '', source: '', notWhen: '' },
    { id: 'c2', title: '工作记录二', topic: '工作', clues: ['工作'], body: '普通正文', section: '', tag: '', useWhen: '', scene: '', source: '', notWhen: '' },
    { id: 'c3', title: '工作记录三', topic: '工作', clues: ['工作'], body: '普通正文', section: '', tag: '', useWhen: '', scene: '', source: '', notWhen: '' },
    { id: 'c4', title: '工作记录四', topic: '工作', clues: ['工作'], body: '普通正文', section: '', tag: '', useWhen: '', scene: '', source: '', notWhen: '' },
  ]
  const m = matchCards(cards, ['工作', '鲸鳍'])
  const rare = m.find((x) => x.card.id === 'c1')
  const common = m.find((x) => x.card.id === 'c2')
  assert.ok(rare && common)
  assert.ok(rare.relevance > common.relevance, `稀有词相关度 ${rare.relevance} 应大于泛词 ${common.relevance}`)
  assert.deepEqual(rare.hits.sort(), ['工作', '鲸鳍'].sort())
})

ok('9.3 相关度优先于豁免/综合分；配额限制豁免卡与同主题；requireClues 空线索返回空', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'a-exempt', title: '日常杂记', weight: 5, exempt: 'weight5', topic: '杂谈', clues: ['日常'], body: '随手写写' })
    addAnchor(root, { id: 'b-strong', title: '日常杂记二', weight: 3, topic: '工作', clues: ['自动化'], body: '普通正文' })
    const cfg = { ...DEFAULT_CONFIG, autoRecall: true, recallCooldownMinutes: 0, recallMinRelevance: 0.01 }
    const r = rankCards(root, { text: '自动化 日常', topK: 3, cfg, requireClues: true, quotas: false, now: new Date('2026-12-19T21:00:00+08:00') })
    assert.equal(r.top.length, 2)
    assert.equal(r.top[0].card.id, 'b-strong') // 相关度 tier 高者排前，尽管它是 w3 且无豁免
    assert.equal(r.top[1].card.id, 'a-exempt')
    assert.ok(r.top[0].tier > r.top[1].tier)
    // 空线索/全是停用词 → 不召回
    const none = rankCards(root, { text: '的 了 是 呢', topK: 3, cfg, requireClues: true, now: new Date('2026-12-19T21:00:00+08:00') })
    assert.deepEqual(none.top, [])
    assert.deepEqual(none.clues, [])
  })
  withRoot((root) => {
    for (let i = 0; i < 4; i++) addAnchor(root, { id: `ex-${i}`, title: `豁免卡${i}`, weight: 5, exempt: 'weight5', topic: 'A', clues: ['主题词'], body: '正文' })
    addAnchor(root, { id: 'norm-1', title: '普通卡', weight: 3, topic: 'B', clues: ['主题词'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallExemptQuota: 2, recallTopicQuota: 2, recallTopK: 5, recallCooldownMinutes: 0 }
    const r = rankCards(root, { text: '主题词', topK: 5, cfg, requireClues: true, quotas: true, now: new Date('2026-12-19T21:00:00+08:00') })
    const exCount = r.top.filter((x) => x.exempt).length
    const topicA = r.top.filter((x) => x.card.topic === 'A').length
    assert.ok(r.top.length <= 5)
    assert.ok(exCount <= 2, `豁免卡配额超了：${exCount}`)
    assert.ok(topicA <= 2, `同主题配额超了：${topicA}`)
    assert.equal(r.top.some((x) => x.card.id === 'norm-1'), true)
  })
})

ok('9.4 冷却：30 分钟内不重复自动推同一张卡；过期后恢复', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'cool-card', title: '像素画对角线要规整', weight: 3, topic: '绘画', clues: ['像素画', '对角线'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallTopK: 3, recallCooldownMinutes: 30 }
    const t0 = new Date('2026-12-19T21:00:00+08:00')
    const r1 = recall(root, { text: '像素画怎么画', topK: 3, cfg, now: t0, requireClues: true, cooldownMinutes: 30, quotas: true })
    assert.equal(r1.top.length, 1)
    assert.equal(r1.top[0].card.id, 'cool-card')
    assert.equal(loadUsage(root).cards['cool-card'].shown, 1)
    const r2 = rankCards(root, { text: '像素画怎么画', topK: 3, cfg, now: new Date(t0.getTime() + 10 * 60_000), requireClues: true, cooldownMinutes: 30, quotas: true })
    assert.equal(r2.top.length, 0)
    const r3 = rankCards(root, { text: '像素画怎么画', topK: 3, cfg, now: new Date(t0.getTime() + 31 * 60_000), requireClues: true, cooldownMinutes: 30, quotas: true })
    assert.equal(r3.top.length, 1)
  })
})

ok('9.5 自动注入精简：只列 id/标题/分数/命中词，不灌正文；停用词不进线索；挂念仍带出', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'card-mem-9', title: '记忆核心自动化升级约定', weight: 4, topic: '工作', clues: ['记忆核心', '自动化'], body: 'SECRET_BODY_SHOULD_NOT_APPEAR 机械动作全自动。' })
    addPending(root, { title: '明晚收尾记忆核心自动化', sourceEventId: 'e-9' })
    const cfg = { ...DEFAULT_CONFIG, recallTopK: 3, recallCooldownMinutes: 0 }
    const ctxText = buildAutoRecallContext(root, cfg, '把记忆核心自动化改一下', { now: new Date('2026-12-19T21:00:00+08:00') })
    assert.ok(ctxText)
    assert.match(ctxText, /card-mem-9/)
    assert.match(ctxText, /记忆核心自动化升级约定/)
    assert.match(ctxText, /挂念账 open 1 条/)
    assert.doesNotMatch(ctxText, /SECRET_BODY_SHOULD_NOT_APPEAR/)
    assert.doesNotMatch(ctxText, /机械动作全自动/)
    assert.doesNotMatch(ctxText, /当前线索：.*的/)
    withRoot((root2) => {
      assert.equal(buildAutoRecallContext(root2, cfg, '的 了 是 在 我 你', { now: new Date('2026-12-19T21:00:00+08:00') }), null)
    })
  })
})

await okAsync('9.6 pre-step 指代词用上文扩展；配置新增 5 项可调生效', async () => {
  await withRoot(async (root) => {
    addAnchor(root, { id: 'card-mem-9', title: '记忆核心自动化升级约定', weight: 4, topic: '工作', clues: ['记忆核心', '自动化'], body: 'SECRET_BODY_SHOULD_NOT_APPEAR' })
    assignAllCardsMode(root)
    const handlers = {}
    const disposers = []
    const fakeCtx = {
      on(event, fn) { (handlers[event] ||= []).push(fn) },
      systemPrompt: { section() {}, context() {} },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      get() { return null },
    }
    const cfg = { ...DEFAULT_CONFIG, root, autoRecall: true, autoOrganize: false, recallTopK: 3, recallCooldownMinutes: 0 }
    const live = installAutoHooks(fakeCtx, () => cfg)
    const pre = handlers['agent/pre-step'] && handlers['agent/pre-step'][0]
    assert.ok(pre)
    const mkUser = (t) => ({ id: 'u-' + Math.random(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: t }] })
    const agent = { id: 'agent-test-1', session: { header: { origin: 'main' } }, followup() {} }
    const run = async (t) => pre({ agent, signal: null }, async () => ({ kind: 'enter', messages: [mkUser(t)] }))
    assert.equal(FOLLOWUP_RE.test('这个再详细说说'), true)
    const d1 = await run('今晚把记忆核心自动化改一下')
    const recallMsg1 = d1.messages.find((m) => m.source && m.source.form === 'recall')
    assert.ok(recallMsg1)
    assert.match(recallMsg1.content[0].text, /card-mem-9/)
    // 「这个再详细说说」本身没有实词，靠上一条上文扩展后仍命中同一张卡
    const d2 = await run('这个再详细说说')
    const recallMsg2 = d2.messages.find((m) => m.source && m.source.form === 'recall')
    assert.ok(recallMsg2, '指代词应扩展上文并触发自动召回')
    assert.match(recallMsg2.content[0].text, /card-mem-9/)
    assert.ok(live.stats.lastAutoRecallAt)
    for (const d of disposers) { try { d() } catch { /* 忽略 */ } }

// 配置：21 项 meta（含 recallEngine、journalRetainDays）；新增项可读可写可钳制
assert.equal(CONFIG_META.length, 21)
    for (const k of ['recallClueLimit', 'recallMinRelevance', 'recallExemptQuota', 'recallTopicQuota', 'recallCooldownMinutes']) {
      assert.equal(CONFIG_META.some((m) => m.key === k), true)
    }
    const c = normalizeConfig({ recallClueLimit: 0, recallMinRelevance: 0.5, recallExemptQuota: 1, recallTopicQuota: 3, recallCooldownMinutes: 10 })
    assert.equal(c.recallClueLimit, 1)
    assert.equal(c.recallMinRelevance, 0.5)
    assert.equal(c.recallExemptQuota, 1)
    assert.equal(c.recallTopicQuota, 3)
    assert.equal(c.recallCooldownMinutes, 10)
    const baseCfg = { ...DEFAULT_CONFIG, root }
    const rep = setConfigOverride(root, baseCfg, 'recallClueLimit', '5')
    assert.equal(rep.effective.recallClueLimit, 5)
    assert.equal(effectiveConfig(baseCfg, root).recallCooldownMinutes, 30)
  })
})

ok('9.7 防噪声：自动召回忽略仅正文命中；口语虚词被过滤', () => {
  withRoot((root) => {
    for (const w of ['这边', '新的', '估计', '的是', '看不到']) assert.equal(isStopTerm(w), true, w + ' 应被过滤')
    assert.deepEqual(extractClues(root, { clues: ['这边', '新的', '估计', '的是', '看不到', '自动召回'] }), ['自动召回'])
    addAnchor(root, { id: 'normal-body-only', title: '普通卡', weight: 3, topic: '杂项', clues: ['日常'], body: '正文里顺带提到 关键词 自动 召回' })
    const cfg = { ...DEFAULT_CONFIG, recallTopK: 5, recallCooldownMinutes: 0, recallMinRelevance: 0.01 }
    // 自动召回：严格匹配 → 仅正文命中不算
    const auto = rankCards(root, { text: '关键词', topK: 5, cfg, requireClues: true, quotas: true, now: new Date('2026-12-19T21:30:00+08:00') })
    assert.equal(auto.top.length, 0)
    assert.equal(auto.activeCount, 1)
    // 手动召回：保留原有正文匹配能力
    const manual = rankCards(root, { text: '关键词', topK: 5, cfg, requireClues: true, quotas: false, now: new Date('2026-12-19T21:30:00+08:00') })
    assert.equal(manual.top.length, 1)
    assert.equal(manual.top[0].card.id, 'normal-body-only')
  })
})

ok('9.8 再防噪：英文按词边界匹配；非词表口水词不进自动线索；任务泛词被过滤', () => {
  withRoot((root) => {
    for (const w of ['ok', '检查', '修改', '准确', '简洁', '回来', '咱们', '洗漱']) assert.equal(isStopTerm(w), true, w + ' 应被过滤')
    const cards = [{ id: 'token-card', title: '小机器怎么连笔记本-局域网不用插', topic: '知识', clues: ['token'], body: '', section: '', tag: '', useWhen: '', scene: '', source: '', notWhen: '' }]
    assert.equal(matchCards(cards, ['ken'], { strict: true }).length, 0) // 英文不按子串匹配（不应命中 "token"）
    assert.equal(matchCards(cards, ['token'], { strict: true }).length, 1)
    addAnchor(root, { id: 'mem-card', title: '记忆核心自动化专属卡', weight: 3, topic: '工作', clues: ['记忆核心'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallCooldownMinutes: 0 }
    const now = new Date('2026-12-19T21:40:00+08:00')
    // 一句和记忆无关的口水话：不应造出线索，也不应命中
    const auto = rankCards(root, { text: '随便聊聊天气和午饭', cfg, requireClues: true, quotas: true, now })
    assert.deepEqual(auto.clues, [])
    assert.deepEqual(auto.top, [])
    // 含词表实词时才召回
    const auto2 = rankCards(root, { text: '记忆核心的事改天再说', cfg, requireClues: true, quotas: true, now })
    assert.ok(auto2.clues.includes('记忆核心'))
    assert.equal(auto2.top.some((x) => x.card.id === 'mem-card'), true)
  })
})

ok('9.9 十轮实测补漏：下了/上了/通知/瞎聊等口语词不再造线索、不再带偏召回', () => {
  withRoot((root) => {
    for (const w of ['下了', '上了', '通知', '正常', '还早', '小时', '瞎聊', '听说', '不知道', '对话', '开始', '助手', '不要']) {
      assert.equal(isStopTerm(w), true, w + ' 应被过滤')
    }
    // 只有噪声词 → 0 线索；真正有内容的词仍保留
    assert.deepEqual(extractClues(root, { clues: ['下了', '通知', '瞎聊', '助手', '不要', '十一点', '出差'] }), ['十一点', '出差'])
    addAnchor(root, { id: 'a-ding', title: '定下了鱼记忆循环的AI适配设计', weight: 4, topic: '记忆', clues: ['记忆'], body: '正文' })
    addAnchor(root, { id: 'a-light', title: '通知重启状态灯', weight: 2, topic: '工具', clues: ['状态灯'], body: '正文' })
    addAnchor(root, { id: 'a-work', title: '工作区挪到 D 盘·工作区', weight: 3, topic: '工作区', clues: ['工作区'], body: '正文' })
    addAnchor(root, { id: 'a-eleven', title: '约定加班日十一点收工', weight: 5, topic: '约定', clues: ['十一点'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallCooldownMinutes: 0 }
    const now = new Date('2026-12-19T21:55:00+08:00')
    // 这些句子之前会推一堆无关卡（定下了/通知重启/工作区），现在应 0 命中
    for (const t of ['外面下了一天雪，明天休息', '等领导通知呗，小问题', '没啥话题，瞎聊呗', '助手真好']) {
      const r = rankCards(root, { text: t, cfg, requireClues: true, quotas: true, now })
      assert.deepEqual(r.top.map((x) => x.card.id), [], `「${t}」不应召回（线索：${r.clues.join('/')}）`)
    }
    // 真内容仍能召回
    const r2 = rankCards(root, { text: '正常十一点吧，该睡了', cfg, requireClues: true, quotas: true, now })
    assert.deepEqual(r2.top.map((x) => x.card.id), ['a-eleven'])
  })
})

ok('9.10 第二轮实测补漏：喜欢/时间/做好/安静/一次等通用词不再当线索', () => {
  withRoot((root) => {
    for (const w of ['喜欢', '时间', '做好', '老实', '安静', '不像', '我想', '要有', '只要', '一次']) {
      assert.equal(isStopTerm(w), true, w + ' 应被过滤')
    }
    assert.deepEqual(extractClues(root, { clues: ['喜欢', '时间', '做好', '安静', '一次', '晚霞', '照片'] }), ['晚霞', '照片'])
    addAnchor(root, { id: 'a-time', title: '时间靠官方 time-context', weight: 3, topic: '工具', clues: ['时间'], body: '正文' })
    addAnchor(root, { id: 'a-like', title: '他喜欢「等着」本身', weight: 4, topic: '情感', clues: ['喜欢'], body: '正文' })
    addAnchor(root, { id: 'a-first', title: '第一次看见窗外的画面', weight: 5, topic: '陪伴', clues: ['画面'], body: '正文' })
    addAnchor(root, { id: 'a-photo', title: '晚霞的照片', weight: 4, topic: '生活', clues: ['照片'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallCooldownMinutes: 0 }
    const now = new Date('2026-12-19T22:20:00+08:00')
    for (const t of ['有时候我喜欢去植物园', '安静的时候看看时间', '做好的饭', '老实讲还行', '一次就好']) {
      const r = rankCards(root, { text: t, cfg, requireClues: true, quotas: true, now })
      assert.deepEqual(r.top.map((x) => x.card.id), [], `「${t}」不应召回（线索：${r.clues.join('/')}）`)
    }
    // 单个两字词「照片」现在自动静默；加上主题词「生活」凑够两个独立线索才召回
    const silent = rankCards(root, { text: '给你看晚霞的照片', cfg, requireClues: true, quotas: true, now })
    assert.deepEqual(silent.top.map((x) => x.card.id), [])
    const r2 = rankCards(root, { text: '给你看晚霞的照片，生活真不错', cfg, requireClues: true, quotas: true, now })
    assert.deepEqual(r2.top.map((x) => x.card.id), ['a-photo'])
  })
})

ok('9.11 治本：自动召回只用线索+主题、按df过滤泛词、单个两字词静默、长词/两词放行', () => {
  withRoot((root) => {
    addAnchor(root, { id: 't-sys', title: '系统的小记录', weight: 3, topic: '电脑', clues: ['系统'], body: '正文' })
    addAnchor(root, { id: 't-pixel', title: '像素画对角线要规整', weight: 3, topic: '绘画', clues: ['像素画', '对角线'], body: '正文' })
    addAnchor(root, { id: 't-eleven', title: '约定加班日十一点收工', weight: 5, topic: '约定', clues: ['十一点'], body: '正文' })
    addAnchor(root, { id: 't-photo', title: '晚霞的照片', weight: 4, topic: '生活', clues: ['照片'], body: '正文' })
    addAnchor(root, { id: 't-title', title: '隐藏关键词标题的卡', weight: 3, topic: '其他', clues: ['日常'], body: '深藏关键词' })
    for (let i = 0; i < 6; i++) addAnchor(root, { id: `t-common-${i}`, title: `泛词卡${i}`, weight: 3, topic: '杂项', clues: ['太常见'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallCooldownMinutes: 0, recallTopK: 5 }
    const now = new Date('2026-12-19T22:40:00+08:00')
    const auto = (text) => rankCards(root, { text, cfg, requireClues: true, quotas: true, now })
    // 单个两字词静默（即使它在词表里）
    assert.deepEqual(auto('系统').clues, [])
    assert.deepEqual(auto('照片').clues, [])
    // 单个三字以上主题词放行
    assert.ok(auto('十一点了该睡了').clues.includes('十一点'))
    assert.equal(auto('十一点了该睡了').top.some((x) => x.card.id === 't-eleven'), true)
    assert.ok(auto('像素画怎么画').clues.includes('像素画'))
    // 两个独立线索放行
    const two = auto('晚霞的照片，生活真不错')
    assert.equal(two.top.some((x) => x.card.id === 't-photo'), true)
    // 自动词表只来自线索/主题：标题/正文里的词不算
    assert.deepEqual(auto('隐藏关键词标题').top.map((x) => x.card.id), [])
    const manual = rankCards(root, { text: '隐藏关键词标题', cfg, requireClues: true, quotas: false, now })
    assert.equal(manual.top.some((x) => x.card.id === 't-title'), true)
    // df 过高（6/11 张卡都带）的泛词自动出局，不靠黑名单
    assert.deepEqual(auto('太常见').clues, [])
    assert.equal(auto('太常见的事，顺便画画像素画').top.some((x) => x.card.id === 't-pixel'), true)
  })
})

ok('9.12 出图请求的任务词扩展：画个自画像能找到“高精度交给千问”，不误触流程图/代码画', () => {
  assert.deepEqual(expandTaskClues('画个自画像'), ['生图', '绘画', '可编辑', '像素画'])
  assert.deepEqual(expandTaskClues('帮我画一张像素画'), ['生图', '绘画', '可编辑', '像素'])
  assert.deepEqual(expandTaskClues('给我做一张头像'), ['生图', '绘画', '可编辑', '像素画'])
  assert.deepEqual(expandTaskClues('我想生成一张海边夕阳的图'), ['生图', '绘画', '可编辑', '像素画'])
  assert.deepEqual(expandTaskClues('帮我改图，把背景换掉'), ['生图', '绘画', '可编辑', '像素画', '改图', '参考图'])
  for (const t of ['今天天气不错', '周末去画室画画', '他叫我大画家鱼', '今天我自己给自己画了幅画', '帮我画个流程图', '做个架构图', '用代码画一幅像素画', '用 Python 画图', '用PIL绘制像素画']) {
    assert.deepEqual(expandTaskClues(t), [], `「${t}」不应触发任务扩展`)
  }
  withRoot((root) => {
    addAnchor(root, { id: 'tool-pref', title: '爱好和工作分开-高精度交给千问', weight: 3, topic: '偏好', clues: ['爱好', '工作', '分工', '千问', '可编辑'], body: '正文' })
    addKnowledge(root, { id: 'k-annot', title: '设定图加中文标注：生图不写字，用代码叠', weight: 3, topic: '绘画', section: '绘画/设定图', tag: '生图', useWhen: '生成设定图后要加中文标注时', clues: ['标注', '设定图'], body: '正文' })
    addAnchor(root, { id: 'noise-measure', title: '他叫我大画家鱼', weight: 5, exempt: 'weight5', topic: '陪伴', clues: ['一张', '画像'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallCooldownMinutes: 0, recallTopK: 5 }
    const now = new Date('2026-12-24T19:50:00+08:00')
    const plain = rankCards(root, { text: '画个自画像', cfg, requireClues: true, quotas: true, now })
    assert.deepEqual(plain.top, [], '不扩展时“画个自画像”抽不出馆内线索——这就是原先漏召回的场景')
    const r = recall(root, { text: '帮我画一张自画像', cfg, now, requireClues: true, cooldownMinutes: 0, quotas: true, expandTasks: true })
    assert.deepEqual(r.clues, ['生图', '绘画', '可编辑', '像素画'])
    const ids = r.top.map((x) => x.card.id)
    assert.ok(ids.slice(0, 2).includes('tool-pref'), '工具偏好卡应排在前二，实际：' + ids.join('/'))
    assert.equal(ids.includes('k-annot'), true, '知识卡的标题/分区/适用时应入场命中')
    assert.equal(ids.includes('noise-measure'), false, '“一张/画像”不应再把无关卡带进来')
    assert.ok(r.top.find((x) => x.card.id === 'tool-pref').hits.includes('可编辑'))
    // 像素画：保留像素专项经验，同时仍接到工具偏好
    const px = rankCards(root, { clues: expandTaskClues('帮我画像素画'), cfg, now, requireClues: true, quotas: true })
    assert.equal(px.clues.includes('像素'), true)
    assert.equal(px.top.some((x) => x.card.id === 'tool-pref'), true)
    // 显式给的线索优先，不被任务扩展覆盖
    const explicit = recall(root, { text: '帮我画图', clues: '自定义线索', cfg, now, requireClues: true, cooldownMinutes: 0, quotas: true, expandTasks: true })
    assert.deepEqual(explicit.clues, ['自定义线索'])
  })
})

ok('9.13 知识卡字段入场：标题/分区/标签/适用时可自动命中，正文/不适用/出处的孤词不算；正文只供取全文', () => {
  withRoot((root) => {
    addKnowledge(root, { id: 'k-title', title: '设定图加中文标注：生图不写字，用代码叠', weight: 3, topic: '绘画', section: '绘画/设定图', tag: '生图', useWhen: '生成设定图后要加中文标注时', notWhen: '独特禁用词别召回', source: '来源孤词别自动召', clues: ['标注', '设定图'], body: '正文孤词别自动召' })
    addAnchor(root, { id: 'a-title-only', title: '仅标题里藏着孔雀石', weight: 3, topic: '日常', clues: ['散步'], body: '正文' })
    const cfg = { ...DEFAULT_CONFIG, recallCooldownMinutes: 0, recallTopK: 5 }
    const now = new Date('2026-12-24T19:50:00+08:00')
    // 以前标题/分区/tag/useWhen 不入自动词表；这句会自动抽出 设定图/中文/标注 等词却一张也命不中
    const text = '这张设定图要加中文标注'
    const rawClues = extractClues(root, { text, cards: undefined, vocabOnly: false })
    assert.ok(rawClues.length > 0)
    const r = rankCards(root, { text, cfg, now, requireClues: true, quotas: true })
    assert.ok(r.clues.length >= 2)
    assert.equal(r.top.length >= 1, true, `应命中知识卡，实际线索：${r.clues.join('/')}`)
    assert.equal(r.top[0].card.id, 'k-title')
    assert.equal(r.top[0].hits.includes('标注') || r.top[0].hits.includes('设定图') || r.top[0].hits.includes('中文'), true)
    // 锚点仍守旧规矩：只有标题顺带提到，不算自动命中
    const anchorOnly = rankCards(root, { text: '孔雀石是什么', cfg, now, requireClues: true, quotas: true })
    assert.equal(anchorOnly.top.some((x) => x.card.id === 'a-title-only'), false)
    // 知识卡的正文、notWhen、source 不进自动词表/范围匹配
    for (const t of ['独特禁用词别召回', '来源孤词别自动召', '正文孤词别自动召', '孔雀石']) {
      const rr = rankCards(root, { text: t, cfg, now, requireClues: true, quotas: true })
      assert.equal(rr.top.some((x) => x.card.id === 'k-title'), false, `「${t}」不应靠正文/notWhen/source 命中知识卡`)
    }
    // 手动指定标题词仍能取到全文；自动注入只放标题/摘要，不放正文
    const ctxText = buildAutoRecallContext(root, { ...cfg, autoRecall: true }, '设定图加中文标注怎么做', { now })
    assert.ok(ctxText && ctxText.includes('k-title'))
    assert.equal(ctxText.includes('正文孤词别自动召'), false)
    const manual = rankCards(root, { text: '中文标注', cfg, now, requireClues: true, quotas: false })
    assert.equal(manual.top.some((x) => x.card.id === 'k-title'), true)
  })
})

await okAsync('9.14 开工速览：新会话首条只带一次目录（全列知识、高权重锚点top5、主题目录），不泄正文、第二轮不再重复', async () => {
  await withRoot(async (root) => {
    addKnowledge(root, { id: 'k-low', title: '低调但救命的经验：配色先定明暗', weight: 1, topic: '绘画', section: '绘画', useWhen: '动笔画之前', clues: ['配色'], body: 'KNOWLEDGE_SECRET_BODY' })
    const weights = [2, 3, 4, 5, 5, 4, 3]
    for (let i = 0; i < 7; i++) addAnchor(root, { id: `a-${i}`, title: `锚点卡${i}`, weight: weights[i], topic: i < 2 ? '重要' : '杂项', clues: [`暗号${i}`], createdAt: `2026-12-1${i}T10:00:00+08:00`, body: 'ANCHOR_SECRET_BODY' })
    assignAllCardsMode(root)
    const now = new Date('2026-12-24T20:00:00+08:00')
    const cfg = { ...DEFAULT_CONFIG, root, autoRecall: true, autoOrganize: false, recallCooldownMinutes: 0, recallTopK: 5 }
    const ov = buildSessionOverview(root, cfg, { now })
    assert.ok(ov && ov.includes('开工速览'))
    assert.match(ov, /知识卡 1 张（全列）/)
    assert.match(ov, /低调但救命的经验：配色先定明暗/)
    assert.equal(ov.includes('KNOWLEDGE_SECRET_BODY'), false)
    assert.equal(ov.includes('ANCHOR_SECRET_BODY'), false)
    const anchorLines = ov.split('\n').filter((l) => l.startsWith('- 锚点卡') || l.startsWith('- 低调'))
    const shownAnchors = anchorLines.filter((l) => l.includes('锚点卡'))
    assert.equal(shownAnchors.length, 5, '高权重锚点只列 top5')
    // 权重 5,5,4,4,3 先上；同为 w3 时较新的卡6挤进前五，卡1出局；w2的卡0也出局
    assert.ok(shownAnchors.some((l) => l.includes('锚点卡6（w3）')))
    assert.ok(shownAnchors.some((l) => l.includes('锚点卡4（w5）')))
    assert.equal(shownAnchors.some((l) => l.includes('锚点卡1（')), false)
    assert.equal(shownAnchors.some((l) => l.includes('锚点卡0（')), false)
    assert.match(ov, /主题目录（/)
    // 空库无速览
    withRoot((empty) => assert.equal(buildSessionOverview(empty, { ...DEFAULT_CONFIG }, { now }), null))
    // 通过真实 pre-step 钩子验证“只一次”
    const handlers = {}
    const disposers = []
    const fakeCtx = {
      on(event, fn) { (handlers[event] ||= []).push(fn) },
      systemPrompt: { section() {}, context() {} },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      get() { return null },
    }
    installAutoHooks(fakeCtx, () => cfg)
    const pre = handlers['agent/pre-step'][0]
    const mkUser = (t) => ({ id: 'u-' + Math.random(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: t }] })
    const agent = { id: 'agent-overview-1', session: { header: { origin: 'main' } }, followup() {} }
    const run = async (t) => pre({ agent, signal: null }, async () => ({ kind: 'enter', messages: [mkUser(t)] }))
    const d1 = await run('早上好呀')
    const ovMsgs1 = d1.messages.filter((m) => m.source && m.source.form === 'overview')
    assert.equal(ovMsgs1.length, 1)
    assert.ok(ovMsgs1[0].content[0].text.includes('开工速览'))
    assert.ok(ovMsgs1[0].content[0].text.includes('低调但救命的经验'))
    const d2 = await run('今天天气不错')
    assert.equal(d2.messages.filter((m) => m.source && m.source.form === 'overview').length, 0, '同一会话第二条真人消息不再带速览')
    // 换一个会话会重新给一次（每个会话的第一次）
    const agent2 = { id: 'agent-overview-2', session: { header: { origin: 'main' } }, followup() {} }
    const d3 = await pre({ agent: agent2, signal: null }, async () => ({ kind: 'enter', messages: [mkUser('我来啦')] }))
    assert.equal(d3.messages.filter((m) => m.source && m.source.form === 'overview').length, 1)
    for (const d of disposers) { try { d() } catch { /* 忽略 */ } }
  })
})

console.log(`\nstep9 tests: ${passed} passed`)

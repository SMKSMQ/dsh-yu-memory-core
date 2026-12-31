// Step 4 检索层自测：线索抽取 / 范围匹配 / 综合分排序 / 前置召回钩子 / 用到记账
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, writeNewFile, readJson } from '../lib/boundary.js'
import {
  parseFrontmatter, loadCards, extractClues, matchCards, rankCards, recall, markUsed, markUsedMany, loadUsage,
} from '../lib/retrieve.js'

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step4-'))
  ensureRoot(root)
  return fn(root)
}
function throws(fn, part) {
  assert.throws(fn, (e) => String(e.message).includes(part), `应抛含「${part}」的错误`)
}

function anchorMd({ id, title, weight = 3, tone = '', topic = '', scene = '', clues = [], exempt = 'none', status = 'active', createdAt = '2026-12-14T20:00:00+08:00', body = '正文' }) {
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
function knowledgeMd({ id, title, weight = 3, section = '未分类', tag = '', useWhen = '', notWhen = '', clues = [], exempt = 'none', status = 'active', created = '2026-12-14T20:00:00+08:00', body = '知识正文' }) {
  return [
    '---',
    `id: ${JSON.stringify(id)}`,
    `title: ${JSON.stringify(title)}`,
    `section: ${JSON.stringify(section)}`,
    `tag: ${JSON.stringify(tag)}`,
    `source: "聊天"`,
    `useWhen: ${JSON.stringify(useWhen)}`,
    `notWhen: ${JSON.stringify(notWhen)}`,
    `created: ${JSON.stringify(created)}`,
    'status: active',
    `weight: ${weight}`,
    `clues: ${JSON.stringify(clues)}`,
    `exempt: ${JSON.stringify(exempt)}`,
    '---',
    '',
    body,
    '',
  ].join('\n')
}

const NOW = new Date('2026-12-15T21:00:00+08:00')

ok('解析 frontmatter：引号字符串、数组、布尔；只加载 active 卡片（跳过 archived）', () => withRoot((root) => {
  const p = parseFrontmatter('---\ntitle: "标题: 带冒号"\nweight: 4\nclues: ["称呼","名字"]\nexempt: none\n---\n\n正文第一行\n第二行\n')
  assert.equal(p.meta.title, '标题: 带冒号')
  assert.equal(p.meta.weight, 4)
  assert.deepEqual(p.meta.clues, ['称呼', '名字'])
  assert.equal(p.meta.exempt, 'none')
  assert.equal(p.body, '正文第一行\n第二行')

  writeNewFile(root, 'anchors/card-a.md', anchorMd({ id: 'card-a', title: '称呼约定', topic: '用户', clues: ['称呼', '名字', '小助手'], body: '他叫我小助手，我叫他用户' }))
  writeNewFile(root, 'anchors/card-old.md', anchorMd({ id: 'card-old', title: '作废的卡', status: 'archived', body: '不该出现' }))
  writeNewFile(root, 'knowledge/entries/know-px.md', knowledgeMd({ id: 'know-px', title: '像素画对角节奏', section: '绘画/像素画', tag: '线条', useWhen: '画像素画时', clues: ['像素画', '对角线'], body: '45° 斜线每行 1 像素' }))
  const { cards, warnings } = loadCards(root)
  assert.equal(warnings.length, 0)
  assert.deepEqual(cards.map((c) => c.id).sort(), ['card-a', 'know-px'])
  const k = cards.find((c) => c.id === 'know-px')
  assert.equal(k.kind, 'knowledge')
  assert.equal(k.section, '绘画/像素画')
  assert.equal(k.useWhen, '画像素画时')
}))

ok('4.1 线索抽取：指定线索优先 + 从当前话抽到词表里的主题/线索词', () => withRoot((root) => {
  writeNewFile(root, 'anchors/card-a.md', anchorMd({ id: 'card-a', title: '称呼约定', topic: '用户', clues: ['称呼', '小助手'] }))
  writeNewFile(root, 'knowledge/entries/know-px.md', knowledgeMd({ id: 'know-px', title: '像素画对角节奏', section: '绘画/像素画', tag: '线条', clues: ['像素画', '对角线'] }))
  const clues = extractClues(root, { text: '今天想聊像素画的对角线怎么走', clues: '画图' })
  assert.equal(clues[0], '画图')
  assert.equal(clues.includes('像素画'), true)
  assert.equal(clues.includes('对角线'), true)
  assert.equal(clues.every((c) => c === c.toLowerCase()), true)
  // 去重
  const clues2 = extractClues(root, { text: '像素画 像素画', clues: '像素画,像素画' })
  assert.equal(clues2.filter((c) => c === '像素画').length, 1)
}))

ok('4.2 范围匹配：线索命中主题团/线索/标题/正文，缩成相关一片；无命中返回空', () => withRoot((root) => {
  writeNewFile(root, 'anchors/card-a.md', anchorMd({ id: 'card-a', title: '称呼约定', topic: '用户', clues: ['称呼', '名字'], body: '他叫我小助手' }))
  writeNewFile(root, 'anchors/card-b.md', anchorMd({ id: 'card-b', title: '备份计划', topic: '系统', clues: ['备份'], body: '每晚 22:50 备份到 D 盘' }))
  writeNewFile(root, 'knowledge/entries/know-px.md', knowledgeMd({ id: 'know-px', title: '像素画对角节奏', section: '绘画/像素画', tag: '线条', clues: ['像素画', '对角线'], body: '45° 斜线每行 1 像素' }))
  const { cards } = loadCards(root)
  const m = matchCards(cards, ['像素画', '对角线'])
  assert.equal(m.length, 1)
  assert.equal(m[0].card.id, 'know-px')
  assert.equal(m[0].hits.includes('像素画'), true)
  // 匹配中文正文
  const m2 = matchCards(cards, ['备份'])
  assert.deepEqual(m2.map((x) => x.card.id), ['card-b'])
  const m3 = matchCards(cards, ['今天天气不错'])
  assert.equal(m3.length, 0)
}))

ok('4.3 综合分排序：用到次数 + 衰减 + 豁免优先 + topK 截断；不改原始 weight', () => withRoot((root) => {
  writeNewFile(root, 'anchors/card-high.md', anchorMd({ id: 'card-high', title: '高频卡', topic: '主题', weight: 4, body: '主题相关' }))
  writeNewFile(root, 'anchors/card-used.md', anchorMd({ id: 'card-used', title: '用过的卡', topic: '主题', weight: 4, body: '主题相关' }))
  writeNewFile(root, 'anchors/card-decay.md', anchorMd({ id: 'card-decay', title: '过期卡', topic: '主题', weight: 4, createdAt: '2026-11-01T00:00:00+08:00', body: '主题相关' }))
  writeNewFile(root, 'anchors/card-exempt.md', anchorMd({ id: 'card-exempt', title: '承诺卡', topic: '主题', weight: 3, exempt: 'promise', body: '主题相关' }))
  // 给 card-used 写 used=4（第二权重 +0.8）
  const usage = { version: 1, cards: { 'card-used': { shown: 1, used: 4, lastShownAt: '2026-12-14T20:00:00+08:00', lastUsedAt: '2026-12-15T20:00:00+08:00', usedIn: ['c1', 'c2', 'c3', 'c4'] } } }
  writeNewFile(root, 'usage/usage.json', JSON.stringify(usage) + '\n')
  const r = rankCards(root, { text: '主题相关的事', now: NOW })
  assert.equal(r.clues.includes('主题'), true)
  assert.equal(r.matchedCount, 4)
  // 豁免卡永远排最前（即使 total 只有 3.0）
  assert.equal(r.top[0].card.id, 'card-exempt')
  // 用过 4 次的 4→总分 4.8 排第二，优于 4.0 的高权卡和 3.6 的衰减卡
  assert.deepEqual(r.top.map((x) => x.card.id), ['card-exempt', 'card-used', 'card-high', 'card-decay'])
  const byId = Object.fromEntries(r.top.map((x) => [x.card.id, x.score]))
  assert.equal(byId['card-used'].total, 4.8)
  assert.equal(byId['card-high'].total, 4)
  assert.equal(byId['card-decay'].decay, -0.4)
  assert.equal(byId['card-decay'].total, 3.6)
  assert.equal(byId['card-exempt'].decay, 0)
  // topK=1 只取一张
  const r1 = rankCards(root, { text: '主题相关的事', topK: 1, now: NOW })
  assert.equal(r1.top.length, 1)
  // 无任何线索时也按综合分给出排序（而不是报错）
  const rAll = rankCards(root, { text: '', now: NOW })
  assert.equal(rAll.top.length, 4)
}))

ok('4.3/4.5 recall 记 shown 不记 used；markUsed 才 +1，同对话同卡只算一次', () => withRoot((root) => {
  writeNewFile(root, 'anchors/card-a.md', anchorMd({ id: 'card-a', title: '称呼约定', topic: '用户', clues: ['称呼', '小助手'], weight: 4, body: '他叫我小助手' }))
  const r1 = recall(root, { text: '还记得我叫小助手吗', now: NOW })
  assert.equal(r1.top.length, 1)
  assert.equal(r1.top[0].card.id, 'card-a')
  let usage = loadUsage(root)
  assert.equal(usage.cards['card-a'].shown, 1)
  assert.equal(usage.cards['card-a'].used, 0)
  const r2 = recall(root, { text: '小助手', now: NOW })
  assert.equal(r2.top.length, 1)
  usage = loadUsage(root)
  assert.equal(usage.cards['card-a'].shown, 2)
  assert.equal(usage.cards['card-a'].used, 0)

  const u1 = markUsed(root, { cardId: 'card-a', conversationId: 'conv-1', now: NOW })
  assert.equal(u1.already, false)
  assert.equal(u1.entry.used, 1)
  assert.equal(u1.second, 0.2)
  assert.equal(u1.entry.lastUsedAt, NOW.toISOString())
  const u2 = markUsed(root, { cardId: 'card-a', conversationId: 'conv-1', now: NOW })
  assert.equal(u2.already, true)
  assert.equal(u2.entry.used, 1)
  const u3 = markUsed(root, { cardId: 'card-a', conversationId: 'conv-2', now: NOW })
  assert.equal(u3.already, false)
  assert.equal(u3.entry.used, 2)
  assert.equal(u3.second, 0.4)
  usage = loadUsage(root)
  assert.deepEqual(usage.cards['card-a'].usedIn, ['conv-1', 'conv-2'])
  assert.equal(readJson(root, 'usage/usage.json').version, 1)

  throws(() => markUsed(root, { cardId: 'no-such', conversationId: 'conv-1' }), '找不到可用的长期卡片')
  throws(() => markUsed(root, { cardId: 'card-a', conversationId: '' }), 'conversationId 必填')
}))

ok('4.5b markUsedMany 批量：去重、同对话同卡只 +1；有坏 id 时整批不落账', () => withRoot((root) => {
  writeNewFile(root, 'anchors/card-a.md', anchorMd({ id: 'card-a', title: '称呼约定', topic: '用户', clues: ['称呼'], weight: 4, body: '甲' }))
  writeNewFile(root, 'anchors/card-b.md', anchorMd({ id: 'card-b', title: '尾巴纸样', topic: '事件', clues: ['尾巴'], weight: 3, body: '乙' }))
  const r = markUsedMany(root, { cardIds: ['card-a', 'card-b', 'card-a'], conversationId: 'conv-batch-1', now: NOW })
  assert.equal(r.results.length, 2)
  assert.deepEqual(r.results.map((x) => [x.cardId, x.already, x.entry.used]), [['card-a', false, 1], ['card-b', false, 1]])
  const again = markUsedMany(root, { cardIds: ['card-a', 'card-b'], conversationId: 'conv-batch-1', now: NOW })
  assert.deepEqual(again.results.map((x) => x.already), [true, true])
  let usage = loadUsage(root)
  assert.equal(usage.cards['card-a'].used, 1); assert.equal(usage.cards['card-b'].used, 1)
  throws(() => markUsedMany(root, { cardIds: ['card-a', 'no-such'], conversationId: 'conv-batch-2' }), '找不到可用的长期卡片：no-such')
  usage = loadUsage(root)
  assert.equal(usage.cards['card-a'].used, 1, '坏 id 导致整批失败时，前一张不能已经写进账本')
}))

await okAsync('工具层：注册 12 个工具 + 系统提示节（前置召回钩子）+ 召回/用到链路走通', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step4-plugin-'))
  ensureRoot(root)
  try {
    writeNewFile(root, 'anchors/card-a.md', anchorMd({ id: 'card-a', title: '称呼约定', topic: '用户', clues: ['称呼', '小助手'], weight: 4, body: '他叫我小助手，我叫他用户' }))
    const mod = await import('../index.js')
    assert.equal(mod.inject.includes('systemPrompt'), true)
    const tools = new Map()
    const sections = []
    const ctx = {
      tools: { register: (t) => tools.set(t.name, t) },
      systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
    }
    mod.apply(ctx, { root })
    assert.ok(tools.size >= 12)
    for (const need of ['memory_recall', 'memory_mark_used']) assert.equal(tools.has(need), true, `缺少工具 ${need}`)
    assert.equal(sections.length, 1)
    const sec = sections[0]
    assert.equal(sec.name, 'yu-memory-core:recall-first')
    assert.equal(sec.interpolate, false)
    assert.match(sec.text, /memory_recall/)
    assert.match(sec.text, /memory_mark_used/)
    assert.match(sec.text, /小账本照日常习惯来用/)
    assert.match(sec.text, /memory_journal/)
    assert.match(sec.text, /查资料、随口瞎扯一般不单独记/)
    assert.match(sec.text, /别为每条消息多开一次工具回合/)
    assert.match(sec.text, /系统|回话前/)
    assert.ok(typeof sec.retirement === 'string' && sec.retirement.length > 0)

    const rec = await tools.get('memory_recall').execute({ text: '今天又聊到小助手' })
    assert.match(rec.text, /召回线索：/)
    assert.match(rec.text, /称呼约定/)
    assert.match(rec.text, /他叫我小助手，我叫他用户/)
    assert.match(rec.text, /不替你决定/)

    const mu1 = await tools.get('memory_mark_used').execute({ cardId: 'card-a', conversationId: 'conv-tool-1' })
    assert.match(mu1.text, /已记用上：card-a｜used=1｜第二权重 \+0\.20/)
    const mu2 = await tools.get('memory_mark_used').execute({ cardId: 'card-a', conversationId: 'conv-tool-1' })
    assert.match(mu2.text, /已记过一次用上，不重复 \+1/)
    assert.equal(tools.get('memory_mark_used').parameters.properties.cardIds.type, 'array')
    writeNewFile(root, 'anchors/card-b.md', anchorMd({ id: 'card-b', title: '尾巴纸样', topic: '事件', clues: ['尾巴'], weight: 3, body: '硬纸板尾翼' }))
    const mb = await tools.get('memory_mark_used').execute({ cardIds: ['card-a', 'card-b'], conversationId: 'conv-tool-2' })
    assert.match(mb.text, /用到记账 2 张｜对话 conv-tool-2/)
    assert.match(mb.text, /card-a：已记用上（used=2/)
    assert.match(mb.text, /card-b：已记用上（used=1/)
    const mb2 = await tools.get('memory_mark_used').execute({ cardIds: ['card-a', 'card-b'], conversationId: 'conv-tool-2' })
    assert.equal((mb2.text.match(/本对话已记过，不重复 \+1/g) || []).length, 2)
    const mbBad = await tools.get('memory_mark_used').execute({ cardIds: ['card-a', 'no-such'], conversationId: 'conv-tool-3' })
    assert.match(mbBad.text, /用到没记上：找不到可用的长期卡片：no-such/)
    assert.equal(loadUsage(root).cards['card-a'].used, 2)
    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /Step 4 检索层/)
    assert.match(st.text, /memory_recall（召回长期记忆）/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await okAsync('无 systemPrompt 服务的旧环境也能加载（钩子安全降级）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step4-fallback-'))
  ensureRoot(root)
  try {
    const mod = await import('../index.js')
    const tools = new Map()
    mod.apply({ tools: { register: (t) => tools.set(t.name, t) } }, { root })
    assert.ok(tools.size >= 12)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\n通过 ${passed} 项`)

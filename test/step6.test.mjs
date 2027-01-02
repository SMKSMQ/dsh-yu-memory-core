// Step 6 长期存放与维护 · 存储层自测：
// 6.1 卡片库 / 6.2 权重账本 / 6.3 衰减 / 6.4 豁免名单 / 6.5 索引重建 + 备份（只增不覆盖）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, writeNewFile, readText, readJson } from '../lib/boundary.js'
import { PATHS, exemptReason } from '../lib/contract.js'
import { markUsed } from '../lib/retrieve.js'
import {
  cardLibrarySummary, buildWeightLedger, listExemptions, rebuildIndex, backupStore,
} from '../lib/maintain.js'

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step6-'))
  ensureRoot(root)
  try { return fn(root) } finally {
    // 测试自己清理临时目录（数据根内不受插件删除约束）
    fs.rmSync(root, { recursive: true, force: true })
  }
}
function cardText(o) {
  const lines = ['---']
  const push = (k, v) => {
    if (v === undefined || v === null) return
    lines.push(`${k}: ${typeof v === 'string' && /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5.\-+\/: ]*$/.test(v) && !/^(true|false|null|~|\d+)$/.test(v) ? v : JSON.stringify(v)}`)
  }
  for (const k of ['id', 'title', 'weight', 'tone', 'topic', 'scene', 'section', 'tag', 'source', 'useWhen', 'notWhen', 'createdAt', 'status', 'exempt', 'clues']) push(k, o[k])
  lines.push('---', o.body || '正文')
  return lines.join('\n') + '\n'
}
function addAnchor(root, o) { writeNewFile(root, `anchors/${o.id}.md`, cardText({ status: 'active', exempt: 'none', ...o })) }
function addKnowledge(root, o) { writeNewFile(root, `knowledge/entries/${o.id}.md`, cardText({ status: 'active', exempt: 'none', ...o })) }

const T0 = new Date('2026-11-01T10:00:00+08:00')
const T1 = new Date('2026-12-15T20:00:00+08:00')
const T2 = new Date('2026-12-15T21:00:00+08:00')
const NOW = new Date('2026-12-16T10:00:00+08:00')

function seed(root) {
  addAnchor(root, { id: 'a-chat', title: '下班回来先打招呼', weight: 4, tone: '笑', topic: '聊天', scene: '下班', createdAt: T0.toISOString(), clues: ['下班', '打招呼', '插件'], body: '晚上好' })
  addAnchor(root, { id: 'b-promise', title: '明晚按总结开始落地', weight: 2, tone: '认真', topic: '承诺', scene: '睡前', createdAt: T0.toISOString(), exempt: 'promise', clues: ['承诺', '落地'], body: '守约' })
  addKnowledge(root, { id: 'c-five', title: '不许给鱼喂奇怪的设定', weight: 5, topic: '规则', section: '规则/边界', tag: '雷点', source: '聊天', useWhen: '涉及设定边界时', notWhen: '不涉及', createdAt: T0.toISOString(), clues: ['边界', '雷点'] })
  addAnchor(root, { id: 'd-identity', title: '旧名字叫小助手', weight: 2, tone: '认真', topic: '身份-名字由来', scene: '初识', createdAt: T0.toISOString(), clues: ['名字', '小助手'], body: '名字由来' })
  addAnchor(root, { id: 'e-old', title: '很久没用的闲聊', weight: 1, tone: '笑', topic: '闲聊', scene: '闲聊', createdAt: T0.toISOString(), clues: ['闲聊'], body: '沉底' })
  addAnchor(root, { id: 'f-work', title: '插件步骤图要对照打勾', weight: 3, tone: '认真', topic: '工作', scene: '做插件', createdAt: T0.toISOString(), clues: ['插件', '步骤图', '记忆'], body: '一步步来' })
  // 用到账：a-chat 用上一次（同对话重复不算），f-work 用上三次（different conversations）
  markUsed(root, { cardId: 'a-chat', conversationId: 'conv-1' }, { now: T2 })
  markUsed(root, { cardId: 'a-chat', conversationId: 'conv-1' }, { now: T2 })
  for (let i = 1; i <= 3; i++) markUsed(root, { cardId: 'f-work', conversationId: `conv-w${i}` }, { now: T2 })
}

ok('6.1 卡片库：只数 active 长期卡（锚点 + 知识），superseded 不算', () => withRoot((root) => {
  seed(root)
  addAnchor(root, { id: 'g-dead', title: '已作废的旧卡', weight: 3, topic: '旧', createdAt: T0.toISOString(), status: 'superseded', clues: ['旧'] })
  const r = cardLibrarySummary(root)
  assert.equal(r.active, 6)
  assert.equal(r.anchors, 5)
  assert.equal(r.knowledge, 1)
  assert.deepEqual(r.warnings, [])
}))

ok('6.2/6.3/6.4 权重账本：综合分=原始权重+用到加分+衰减，豁免为 0 衰减，少用的沉底；原始卡不改', () => withRoot((root) => {
  seed(root)
  const before = readText(root, 'anchors/e-old.md')
  const r = buildWeightLedger(root, { now: NOW })
  const byId = Object.fromEntries(r.doc.cards.map((c) => [c.id, c]))
  assert.equal(byId['a-chat'].used, 1)
  assert.equal(byId['a-chat'].second, 0.2)
  assert.equal(byId['a-chat'].decay, 0)
  assert.equal(byId['a-chat'].total, 4.2)
  assert.equal(byId['f-work'].used, 3)
  assert.equal(byId['f-work'].second, 0.6)
  assert.equal(byId['f-work'].total, 3.6)
  assert.equal(byId['b-promise'].decay, 0)
  assert.equal(byId['b-promise'].exempt, true)
  assert.equal(byId['b-promise'].exemptReason, 'promise')
  assert.equal(byId['b-promise'].total, 2)
  assert.equal(byId['c-five'].exemptReason, 'weight5')
  assert.equal(byId['c-five'].total, 5)
  assert.equal(byId['d-identity'].exemptReason, 'identity')
  assert.equal(byId['d-identity'].total, 2)
  // e-old：45 天没用 → floor(45/7)=6 步，封顶 -0.4
  assert.equal(byId['e-old'].decay, -0.4)
  assert.equal(byId['e-old'].total, 0.6)
  assert.equal(byId['e-old'].sinking, true)
  assert.equal(byId['a-chat'].sinking, false)
  // 排序：综合分降序 c(5) → a(4.2) → f(3.6) → b(2, w2) → d(2, w2) → e(0.6)
  assert.deepEqual(r.doc.cards.map((c) => c.id), ['c-five', 'a-chat', 'f-work', 'b-promise', 'd-identity', 'e-old'])
  assert.deepEqual(r.doc.summary, { active: 6, exempt: 3, sinking: 1 })
  const fileDoc = readJson(root, PATHS.weights)
  assert.equal(fileDoc.cards.length, 6)
  assert.equal(fileDoc.config.decayStep, 0.1)
  assert.equal(readText(root, 'anchors/e-old.md'), before, '账本是派生的：卡片原文一字不改')
}))

ok('6.4 豁免名单：列出承诺/weight5/身份类，其他不在名单里', () => withRoot((root) => {
  seed(root)
  assert.equal(exemptReason({ weight: 4, topic: '聊天' }), null)
  assert.equal(exemptReason({ weight: 5, topic: '规则' }), 'weight5')
  assert.equal(exemptReason({ weight: 2, topic: '自我认知' }), 'identity')
  assert.equal(exemptReason({ weight: 2, exempt: true }), 'listed')
  const r = listExemptions(root)
  const ids = r.rows.map((x) => x.id).sort()
  assert.deepEqual(ids, ['b-promise', 'c-five', 'd-identity'])
  const why = Object.fromEntries(r.rows.map((x) => [x.id, x.reason]))
  assert.equal(why['b-promise'], 'promise')
  assert.equal(why['c-five'], 'weight5')
  assert.equal(why['d-identity'], 'identity')
}))

ok('6.5 索引：主题簇 + 线索索引从 active 卡重算，可重复重建', () => withRoot((root) => {
  seed(root)
  const r = rebuildIndex(root, { now: NOW })
  assert.equal(r.cardCount, 6)
  assert.equal(r.clusterCount, 6)
  assert.ok(r.cueCount >= 6)
  const clusters = readJson(root, PATHS.clusters)
  const work = clusters.clusters.find((c) => c.name === '工作')
  assert.equal(work.count, 1)
  assert.match(work.summary, /插件步骤图要对照打勾/)
  const cues = readJson(root, PATHS.cues)
  assert.ok(cues.map['插件'].includes('a-chat'))
  assert.ok(cues.map['插件'].includes('f-work'))
  assert.ok(cues.map['身份-名字由来'].includes('d-identity'))
  const again = rebuildIndex(root, { now: NOW })
  assert.equal(again.clusterCount, 6)
}))

ok('6.5 备份：新建快照、含清单、备份里不含 backups 自身、同秒重名自动 -2 不覆盖旧备份', () => withRoot((root) => {
  seed(root)
  const b1 = backupStore(root, { now: NOW, label: '更新前' })
  assert.match(b1.dir, /^backups\/backup-20261216-100000-更新前$/)
  // 5 张锚点 + 1 张知识 + manifest.json + usage/usage.json = 8 个文件
  assert.equal(b1.files, 8)
  const meta = readJson(root, `${b1.dir}/BACKUP.json`)
  assert.equal(meta.kind, 'memory-core-backup')
  assert.equal(meta.label, '更新前')
  assert.equal(meta.items.length, 8)
  assert.equal(readText(root, `${b1.dir}/anchors/a-chat.md`), readText(root, 'anchors/a-chat.md'))
  // 再备一次（同一时刻 + 同一标签）：应自动加 -2，旧备份原样保留
  const b2 = backupStore(root, { now: NOW, label: '更新前' })
  assert.match(b2.dir, /^backups\/backup-20261216-100000-更新前-2$/)
  assert.equal(b2.files, 8, '备份不套娃：不含 backups/ 自身')
  assert.ok(meta.items.every((it) => !it.path.startsWith('backups/')))
  assert.equal(readText(root, `${b1.dir}/anchors/a-chat.md`), readText(root, 'anchors/a-chat.md'))
  // 第三份：不删旧备份，三个文件夹都在
  const b3 = backupStore(root, { now: NOW, label: '更新前' })
  assert.match(b3.dir, /-3$/)
  const dirs = fs.readdirSync(path.join(root, 'backups'))
  assert.equal(dirs.length, 3)
}))

ok('空库：权重账本/索引/备份都不报错', () => withRoot((root) => {
  const w = buildWeightLedger(root, { now: NOW })
  assert.equal(w.doc.summary.active, 0)
  assert.deepEqual(w.doc.cards, [])
  const ix = rebuildIndex(root, { now: NOW })
  assert.equal(ix.cardCount, 0)
  assert.equal(ix.clusterCount, 0)
  const bk = backupStore(root, { now: NOW })
  assert.ok(bk.files >= 1, '空库也会备份 manifest 与已生成的派生文件')
  assert.ok(readJson(root, `${bk.dir}/BACKUP.json`))
  assert.deepEqual(listExemptions(root).rows, [])
}))

await okAsync('工具层：注册 ≥19 个工具，memory_weights / exempt_list / rebuild_index / backup 可用，状态带 Step 6', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step6-plugin-'))
  ensureRoot(root)
  try {
    seed(root)
    const mod = await import('../index.js')
    const tools = new Map()
    const sections = []
    const ctx = {
      tools: { register: (t) => tools.set(t.name, t) },
      systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
    }
    mod.apply(ctx, { root })
    assert.ok(tools.size >= 19)
    for (const need of ['memory_weights', 'memory_exempt_list', 'memory_rebuild_index', 'memory_backup']) {
      assert.equal(tools.has(need), true, `缺少工具 ${need}`)
    }
    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /Step 6 存储层/)
    assert.match(st.text, /长期卡 锚点 5 \/ 知识 1（active 6）/)
    assert.match(st.text, /memory_weights/)
    assert.match(st.text, /memory_backup/)

    const w = await tools.get('memory_weights').execute({ limit: 3 })
    assert.match(w.text, /权重账本：长期卡 6 张｜豁免 3｜沉底 1/)
    assert.match(w.text, /1\. \[知识\] c-five/)
    assert.match(w.text, /2\. \[锚点\] a-chat/)
    assert.match(w.text, /原始w4｜用到1\(\+0\.20\)/)
    assert.match(w.text, /还有 3 条/)

    const ex = await tools.get('memory_exempt_list').execute({})
    assert.match(ex.text, /豁免名单 3 张/)
    assert.match(ex.text, /\[承诺\] 锚点 b-promise/)
    assert.match(ex.text, /\[权重5\] 知识 c-five/)
    assert.match(ex.text, /\[身份类\] 锚点 d-identity/)

    const ix = await tools.get('memory_rebuild_index').execute({})
    assert.match(ix.text, /索引已重建：长期卡 6 张 → 主题簇 6 个/)
    assert.ok(readJson(root, PATHS.cues).map['插件'].includes('f-work'))

    const bk = await tools.get('memory_backup').execute({ label: '工具测试' })
    assert.match(bk.text, /已备份新库/)
    // 6 张卡 + manifest + usage.json + weights.json + clusters.json + cues.json = 11；
    // 加上运行留下的 logs/automation-state.json 与 logs/events.jsonl，共 13 个文件；
    // MODE-3 起启动自动补归属会再写 modes/attribution.jsonl，共 14 个文件。
    assert.match(bk.text, /14 个文件/)
    assert.match(bk.text, /只增不删/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\n通过 ${passed} 项`)

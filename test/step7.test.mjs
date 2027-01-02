// Step 7 自动化与包装 · 整合层自测：
// 7.1 工具与钩子 / 7.2 配置与面板 / 7.3 完成度自测（单测 + 模拟对话全流程）；旧库迁移已收口退役
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, writeNewFile, readJson } from '../lib/boundary.js'
import { PATHS, dayStamp } from '../lib/contract.js'
import { rebuildIndex, buildWeightLedger } from '../lib/maintain.js'
import { runStartupHooks, hasBackupOnDay } from '../lib/automation.js'
import {
  effectiveConfig, configReport, setConfigOverride, resetConfigOverrides, CONFIG_META,
} from '../lib/configpanel.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
function throws(fn, part) {
  assert.throws(fn, (e) => String(e.message).includes(part), `应抛含「${part}」的错误`)
}
function withRoot(fn, prefix = 'yu-memory-step7-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  ensureRoot(root)
  try { return fn(root) } finally {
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

const T0 = new Date('2026-11-01T10:00:00+08:00')
const T1 = new Date('2026-12-15T20:00:00+08:00')
const T2 = new Date('2026-12-15T21:00:00+08:00')

ok('7.1 启动钩子：自动重建索引+权重账本；autoBackupOnStart 当天只备一次', () => withRoot((root) => {
  addAnchor(root, { id: 'a1', title: '今晚做第七步', weight: 4, topic: '工作', createdAt: T0.toISOString(), clues: ['第七步', '插件'], body: '步骤图对照' })
  const r1 = runStartupHooks(root, { autoIndex: true, autoBackupOnStart: true }, { now: T1 })
  assert.equal(r1.ok, true)
  assert.equal(r1.index.cardCount, 1)
  assert.ok(r1.index.clusterCount >= 1)
  assert.equal(r1.weights.active, 1)
  assert.equal(r1.backup.skipped, false)
  assert.ok(fs.existsSync(path.join(root, 'index', 'clusters.json')))
  assert.ok(fs.existsSync(path.join(root, 'usage', 'weights.json')))
  assert.equal(hasBackupOnDay(root, T1), true)
  const r2 = runStartupHooks(root, { autoIndex: true, autoBackupOnStart: true }, { now: T2 })
  assert.equal(r2.backup.skipped, true)
  assert.equal(r2.backup.reason, '当天已有备份')
  const r3 = runStartupHooks(root, { autoIndex: false, autoBackupOnStart: false }, { now: T2 })
  assert.equal(r3.index, null)
  assert.equal(r3.backup, null)
}))

ok('7.2 配置面板：阈值/开关写入 config.json 立即生效，非法键/越界拒绝，reset 恢复初始，root 只读', () => withRoot((root) => {
  const base = { root }
  assert.equal(CONFIG_META.length, 21)
  for (const k of ['autoOrganize', 'autoRecall', 'eveningHour', 'reviewGapHours', 'recallClueLimit', 'recallMinRelevance', 'recallExemptQuota', 'recallTopicQuota', 'recallCooldownMinutes', 'recallEngine']) assert.equal(CONFIG_META.some((m) => m.key === k), true)
  let eff = effectiveConfig(base, root)
  assert.equal(eff.recallTopK, 6)
  assert.equal(eff.autoIndex, true)
  assert.equal(eff.autoBackupOnStart, false)
  assert.equal(eff.recallHook, true)
  const rep1 = setConfigOverride(root, base, 'recallTopK', '8')
  assert.equal(rep1.effective.recallTopK, 8)
  assert.equal(rep1.overrides.recallTopK, 8)
  assert.equal(readJson(root, PATHS.config).overrides.recallTopK, 8)
  const rep2 = setConfigOverride(root, base, 'autoBackupOnStart', 'true')
  assert.equal(rep2.effective.autoBackupOnStart, true)
  assert.equal(effectiveConfig(base, root).autoBackupOnStart, true)
  throws(() => setConfigOverride(root, base, 'root', 'E:\\other'), '不可调项')
  throws(() => setConfigOverride(root, base, 'recallTopK', '0'), '超出范围')
  throws(() => setConfigOverride(root, base, 'decayDays', '1.5'), '整数')
  throws(() => setConfigOverride(root, base, 'autoIndex', 'maybe'), '开关')
  const rep3 = resetConfigOverrides(root, base)
  assert.deepEqual(rep3.overrides, {})
  assert.equal(rep3.effective.recallTopK, 6)
  assert.equal(configReport(base, root).rows.length, CONFIG_META.length)
}))

await okAsync('7.3 完成度自测：模拟对话全流程（记进来→睡觉整理→召回/挂念/用到→权重豁免→配置面板→启动钩子）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step7-flow-'))
  ensureRoot(root)
  try {
    const mod = await import('../index.js')
    const tools = new Map()
    const sections = []
    const ctx = {
      tools: { register: (t) => tools.set(t.name, t) },
      systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
    }
    mod.apply(ctx, { root })
  assert.equal(tools.size, 32)
    for (const need of ['memory_config', 'memory_status', 'memory_recall', 'memory_activation_shadow']) assert.equal(tools.has(need), true)
    assert.equal(tools.has('memory_migrate'), false)
    assert.equal(sections.length, 1)
    assert.match(sections[0].name, /yu-memory-core:recall-first/)

    const today = dayStamp(new Date())
    const c1 = await tools.get('memory_candidate').execute({ eventId: 'chat:ev-1', title: '今晚按步骤图做第七步', body: '先做 7.1-7.4，7.5 暂缓', topic: '工作', clues: '步骤图,插件', weightHint: 4, tone: '认真' })
    const candId = /已记候选卡：(cand-[^\n]+)/.exec(c1.text)[1]
    const j1 = await tools.get('memory_journal').execute({ eventId: 'chat:ev-1', text: '晟说打包发布先不做了，做到 7.4' })
    assert.match(j1.text, /已写入小账本/)
    const col1 = await tools.get('memory_collect').execute({ title: '官方插件文档', source: 'D:\\DeepSeek Harness\\resources\\app.asar\\dsh\\docs', summary: 'Config 与生命周期钩子', kind: 'note', clues: '插件,文档' })
    assert.match(col1.text, /已收入排队：col-/)
    const p1 = await tools.get('memory_pending_add').execute({ title: '明晚一起看记忆核心前端清单', sourceEventId: 'chat:ev-2', clues: '前端,清单' })
    const pendId = /已记挂念：(pend-[^\n]+)/.exec(p1.text)[1]
    const p2 = await tools.get('memory_pending_add').execute({ title: '问问晟新备份要不要再看一眼', sourceEventId: 'chat:ev-3' })
    const pend2 = /已记挂念：(pend-[^\n]+)/.exec(p2.text)[1]

    const ev = await tools.get('memory_evening_screen').execute({ day: today })
    assert.match(ev.text, /晚间初筛/)
    assert.match(ev.text, new RegExp(candId))
    const pr = await tools.get('memory_promote').execute({ candidateId: candId, weight: 4, kind: 'anchor', tone: '认真', topic: '工作', clues: '步骤图,插件' })
    assert.match(pr.text, /转正完成/)
    const cardId = /锚点卡：(card-[^\n]+?) →/.exec(pr.text)[1]

    const rec1 = await tools.get('memory_recall').execute({ text: '继续做插件步骤图', topK: 3 })
    assert.match(rec1.text, new RegExp(cardId))
    assert.match(rec1.text, /挂念账 open 2 条/)
    assert.match(rec1.text, new RegExp(pendId))
    const mu1 = await tools.get('memory_mark_used').execute({ cardId, conversationId: 'conv-flow-1' })
    assert.match(mu1.text, /已记用上/)
    const mu2 = await tools.get('memory_mark_used').execute({ cardId, conversationId: 'conv-flow-1' })
    assert.match(mu2.text, /已记过一次用上/)

    const pc = await tools.get('memory_pending_close').execute({ id: pendId, result: '第七步 7.1-7.4 都做完了' })
    assert.match(pc.text, /已沉淀候选卡：cand-/)
    const pl = await tools.get('memory_pending_list').execute({ status: 'open' })
    assert.match(pl.text, new RegExp(pend2))
    assert.doesNotMatch(pl.text, new RegExp(pendId))

    const w = await tools.get('memory_weights').execute({})
    assert.match(w.text, /长期卡 1 张/)
    assert.match(w.text, /用到1\(\+0.20\)/)
    const ex = await tools.get('memory_exempt_list').execute({})
    assert.match(ex.text, /豁免名单目前是空的/)
    assert.match((await tools.get('memory_rebuild_index').execute({})).text, /索引已重建/)
    assert.match((await tools.get('memory_backup').execute({ label: '自测' })).text, /已备份新库/)

    const cg = await tools.get('memory_config').execute({ action: 'get' })
    assert.match(cg.text, /recallTopK = 6/)
    const cs = await tools.get('memory_config').execute({ action: 'set', key: 'recallTopK', value: '2' })
    assert.match(cs.text, /已设置 recallTopK = 2/)
    const cs2 = await tools.get('memory_config').execute({ action: 'set', key: 'autoBackupOnStart', value: 'true' })
    assert.match(cs2.text, /自动备份/)
    const csBad = await tools.get('memory_config').execute({ action: 'set', key: 'nope', value: '1' })
    assert.match(csBad.text, /配置没改成：不可调项/)
    assert.match((await tools.get('memory_config').execute({ action: 'reset' })).text, /已清空面板覆盖项/)

    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /Step 7 自动化与包装/)
    assert.match(st.text, /启动钩子/)
    assert.match(st.text, /memory_config（配置面板）/)
    assert.doesNotMatch(st.text, /memory_migrate|旧数据移植/)

    // 重新加载（模拟重载）：autoBackupOnStart=true + 当天还没备份（前面备的是 label 自测，不是 backup-当天-000000? 备份名以 backup-YYYYMMDD-HHMMSS-自测 开头，所以当天已有 -->
    // 这里把之前的自测备份挪走以验证自动备份钩子）
    const bdir = path.join(root, 'backups')
    for (const e of fs.readdirSync(bdir)) {
      if (e.startsWith('backup-')) fs.rmSync(path.join(bdir, e), { recursive: true, force: true })
    }
    await tools.get('memory_config').execute({ action: 'set', key: 'autoBackupOnStart', value: 'true' })
    const tools2 = new Map()
    mod.apply({ tools: { register: (t) => tools2.set(t.name, t) }, systemPrompt: { section: () => () => {} } }, { root })
    const st2 = await tools2.get('memory_status').execute({})
    assert.match(st2.text, /自动备份 backups\/backup-/)
    assert.deepEqual(rebuildIndex(root).cardCount, 1)
    assert.deepEqual(buildWeightLedger(root, { now: new Date() }).warnings, [])
    fs.rmSync(root, { recursive: true, force: true })
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true })
    throw e
  }
})

console.log(`\n通过 ${passed} 项`)

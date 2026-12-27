// Step 10 DSH 前端自测：
// 只读视图 / 干跑不落账 / 收件箱动作 / 挂念幂等与半成功恢复 / 设置热更新 / HTTP 边界 / 客户端挂载。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { ensureRoot, writeNewFile } from '../lib/boundary.js'
import { DEFAULT_CONFIG, PATHS } from '../lib/contract.js'
import { addCandidate, listAllCandidates, toLocalIso } from '../lib/capture.js'
import { effectiveConfig } from '../lib/configpanel.js'
import { addPending, closePending, listPending, listAllPending } from '../lib/pending.js'
import { openPendingCards, runAutoMaintenance, loadAutoState } from '../lib/routine.js'
import { rankCards } from '../lib/retrieve.js'
import { readLibrary, readLibraryOverview, readLibraryCard, readInbox, dryRunRecall } from '../lib/studio.js'
import { createMemoryService, handleMemoryApi, installWebApi, installWebApiWhenReady, API_PREFIX } from '../lib/webapi.js'
import { readAiGuide } from '../lib/manual.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.stack || e.message); process.exitCode = 1 }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.stack || e.message); process.exitCode = 1 }
}
function withRoot(fn, prefix = 'yu-memory-step10-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  ensureRoot(root)
  return fn(root)
}
function addAnchor(root, o) {
  const lines = ['---']
  for (const k of ['id', 'title', 'weight', 'tone', 'topic', 'section', 'createdAt', 'status', 'exempt']) {
    if (o[k] !== undefined) lines.push(`${k}: ${typeof o[k] === 'string' && /[\s:]/.test(o[k]) ? JSON.stringify(o[k]) : o[k]}`)
  }
  if (o.clues) lines.push(`clues: ${JSON.stringify(o.clues)}`)
  lines.push('---', '', o.body || '正文', '')
  writeNewFile(root, `${o.kind === 'knowledge' ? 'knowledge/entries' : 'anchors'}/${o.id}.md`, lines.join('\n'))
}
function snapshot(dir) {
  const out = {}
  const walk = (cur) => {
    if (!fs.existsSync(cur)) return
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const abs = path.join(cur, ent.name)
      if (ent.isDirectory()) walk(abs)
      else {
        const st = fs.statSync(abs)
        out[path.relative(dir, abs).replace(/\\/g, '/')] = `${st.size}:${st.mtimeMs}:${fs.readFileSync(abs).toString('base64')}`
      }
    }
  }
  walk(dir)
  return out
}
function harness(root, now) {
  const baseCfg = { ...DEFAULT_CONFIG, root }
  let cfg = effectiveConfig(baseCfg, root)
  const clock = () => new Date(now)
  const service = createMemoryService({
    baseCfg, getCfg: () => cfg, setCfg: (next) => { cfg = next }, clock,
    getLive: () => ({ lastAutoRecallAt: now }),
    getEvents: () => [{ type: 'auto-recall', at: now }],
    getStartup: () => ({ ok: true, webApi: { installed: true, prefix: API_PREFIX } }),
  })
  return { service, baseCfg, getCfg: () => cfg, now }
}

const NOW = '2026-12-20T10:30:00+08:00'
const nowDate = new Date(NOW)

ok('10.1 图书馆只读：列表只发摘要、点开才取全文；用量分数齐全，读多少遍都不改文件', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'cherry-note', title: '樱桃测试台', weight: 4, tone: '笑', topic: '记忆测试', createdAt: '2026-12-20T09:00:00+08:00', exempt: 'none', clues: ['樱桃', '测试台'], body: '一颗用来验收的樱桃。' })
    addAnchor(root, { id: 'paint-note', kind: 'knowledge', title: '颜色分配', weight: 3, section: '绘画', createdAt: '2026-12-19T09:00:00+08:00', exempt: 'none', clues: ['颜色'], body: '颜色有限时，分配比挑选更重要。' })
    addAnchor(root, { id: 'archived-note', title: '早睡了的旧卡', weight: 3, topic: '旧事', createdAt: '2026-12-18T09:00:00+08:00', status: 'archived', exempt: 'none', clues: ['旧卡'], body: '不该出现。' })
    writeNewFile(root, 'usage/usage.json', JSON.stringify({ version: 1, cards: { 'cherry-note': { shown: 5, used: 2, lastShownAt: '2026-12-20T10:00:00+08:00', lastUsedAt: '2026-12-20T10:01:00+08:00', usedIn: ['c1', 'c2'] } } }))
    const before = snapshot(root)
    for (let i = 0; i < 3; i++) {
      const lib = readLibrary(root, effectiveConfig({ root }, root), { now: nowDate })
      assert.equal(lib.total, 2)
      assert.equal(lib.warnings.length, 0)
      const cherry = lib.cards.find((c) => c.id === 'cherry-note')
      assert.equal(cherry.topic, '记忆测试')
      assert.equal(cherry.used, 2)
      assert.equal(cherry.shown, 5)
      assert.equal(cherry.kind, 'anchor')
      assert.equal(typeof cherry.score.total, 'number')
      assert.ok(cherry.score.total > 4)
      assert.equal(Object.prototype.hasOwnProperty.call(cherry, 'body'), false, '列表不应发送正文全文')
      assert.match(cherry.excerpt, /一颗用来验收的樱桃/)
      const paint = lib.cards.find((c) => c.id === 'paint-note')
      assert.equal(paint.topic, '绘画')
      assert.equal(paint.kind, 'knowledge')
      assert.equal(paint.weight, 3)
      const detail = readLibraryCard(root, effectiveConfig({ root }, root), 'cherry-note', { now: nowDate })
      assert.equal(detail.card.body, '一颗用来验收的樱桃。')
      assert.ok(detail.card.score.total > 4)
      assert.equal(detail.card.used, 2)
      assert.equal(detail.card.tone, '笑')
      assert.equal(detail.card.exemptReason, '')
      assert.throws(() => readLibraryCard(root, effectiveConfig({ root }, root), 'no-such-card'), /没有找到这张卡/)
    }
    assert.deepEqual(snapshot(root), before)
  })
})

ok('10.2 回忆测试台只算不写：预览出线索、排名与配额/冷却诊断，不改 shown、冷却、权重、自动化状态', () => {
  withRoot((root) => {
    const firstMs = new Date('2026-12-20T10:00:00+08:00').toISOString()
    addAnchor(root, { id: 'cherry-note', title: '樱桃测试台', weight: 4, tone: '笑', topic: '记忆测试', createdAt: '2026-12-20T09:00:00+08:00', exempt: 'none', clues: ['樱桃', '测试台'], body: '一颗用来验收的樱桃。' })
    addAnchor(root, { id: 'second-note', title: '樱桃保存', weight: 2, topic: '记忆测试', createdAt: '2026-12-19T09:00:00+08:00', exempt: 'none', clues: ['樱桃'], body: '第二张同主题卡。' })
    writeNewFile(root, 'usage/usage.json', JSON.stringify({ version: 1, cards: { 'cherry-note': { shown: 2, used: 1, lastShownAt: firstMs, lastUsedAt: firstMs, usedIn: ['old'] } }, automations: { untouched: true } }))
    writeNewFile(root, 'logs/automation-state.json', JSON.stringify({ version: 1, lastRunAt: '2026-12-20T02:30:00.000Z' }))
    const before = snapshot(root)
    const cfg = { ...effectiveConfig({ root }, root), recallCooldownMinutes: 30, recallTopK: 6 }
    const r = dryRunRecall(root, cfg, { text: '樱桃测试台', now: nowDate })
    assert.equal(r.readOnly, true)
    assert.deepEqual(r.clues, ['樱桃', '测试台'])
    assert.ok(r.top.length >= 1)
    assert.equal(r.top[0].card.id, 'cherry-note')
    assert.ok(r.top[0].hits.includes('樱桃'))
    assert.ok(r.rule.strict && r.rule.cooldownMinutes === 30)
    assert.ok(Array.isArray(r.ranked) && Array.isArray(r.belowCutoff))
    assert.ok(r.counts.active === 2 && r.counts.selected === r.top.length)
    assert.equal(r.evaluated, true)
    assert.equal(r.unmatched.length, 0)
    assert.deepEqual(snapshot(root), before)
    // 同一句话另一时刻：fresh 卡片进冷却，只出现在解释里，top 不选它，账本仍一字不动。
    const soon = new Date('2026-12-20T10:05:00+08:00')
    const cooled = dryRunRecall(root, cfg, { text: '樱桃测试台', now: soon })
    assert.equal(cooled.top.some((x) => x.card.id === 'cherry-note'), false)
    assert.equal(cooled.cooledDown.some((x) => x.card.id === 'cherry-note'), true)
    assert.deepEqual(snapshot(root), before)
    assert.throws(() => dryRunRecall(root, cfg, { text: '   ', now: nowDate }), /先写一句/)
    assert.throws(() => dryRunRecall(root, cfg, { text: '长'.repeat(2001), now: nowDate }), /太长/)
    const quiet = dryRunRecall(root, cfg, { text: '的', now: nowDate })
    assert.equal(quiet.clues.length, 0)
    assert.equal(quiet.evaluated, false, '零线索时没有真正评估任何卡片，界面不应声称没有落选者')
    assert.deepEqual(snapshot(root), before)
  })
})

ok('10.2b 回忆测试台诊断补全：没命中线索的卡片单独可见，不混进入选或门槛落选', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'hit-note', title: '樱桃测试台', weight: 4, topic: '记忆测试', createdAt: NOW, exempt: 'none', clues: ['樱桃', '测试台'], body: '正文甲' })
    addAnchor(root, { id: 'miss-note', title: '蓝莓保存', weight: 4, topic: '另一主题', createdAt: NOW, exempt: 'none', clues: ['蓝莓'], body: '正文乙' })
    const cfg = { ...effectiveConfig({ root }, root), recallTopK: 1, recallCooldownMinutes: 0 }
    const r = dryRunRecall(root, cfg, { text: '樱桃测试台', now: nowDate })
    assert.equal(r.evaluated, true)
    assert.equal(r.unmatched.length, 1)
    assert.equal(r.unmatched[0].card.id, 'miss-note')
    assert.equal(r.matchedCount, 1)
    assert.equal(r.top.every((it) => it.card.id !== 'miss-note'), true)
  })
})

ok('10.3 复核收件箱：手动转正与丢弃都只追加状态，不删历史；空/非法动作被拒绝', () => {
  withRoot((root) => {
    const a = addCandidate(root, { id: 'cand-a', eventId: 'e-a', title: '候选甲', body: '甲正文', clues: ['甲线索'], topic: '测试', createdAt: NOW })
    const b = addCandidate(root, { id: 'cand-b', eventId: 'e-b', title: '候选乙', body: '乙正文', createdAt: NOW })
    const { service } = harness(root, NOW)
    let inbox = service.inbox()
    assert.deepEqual(inbox.pending.map((c) => c.id), ['cand-a', 'cand-b'])
    const pr = service.promote({ candidateId: a.id, weight: 4, kind: 'anchor', title: '候选甲转正', body: '甲定稿正文', tone: '认真', topic: '测试', clues: '甲线索,验收', exempt: 'none' })
    assert.equal(pr.cards.length, 1)
    assert.match(pr.message, /已转正/)
    const dr = service.drop({ candidateId: b.id, reason: '只是一句闲聊，不留' })
    assert.match(dr.message, /标记为不留/)
    inbox = service.inbox()
    assert.equal(inbox.pending.length, 0)
    assert.equal(inbox.recent.length, 2)
    assert.equal(inbox.recent.some((c) => c.id === b.id && c.status === 'dropped' && c.dismissedReason === '只是一句闲聊，不留'), true)
    const all = listAllCandidates(root)
    assert.equal(all.length, 2)
    assert.equal(service.library().total, 1)
    assert.equal(service.library().cards[0].title, '候选甲转正')
    assert.equal(service.library().cards[0].weight, 4)
    assert.ok(inbox.history.length >= 2)
    assert.throws(() => service.promote({ candidateId: 'no-such', weight: 4 }), /找不到|没有/)
    assert.throws(() => service.drop({ candidateId: 'cand-a' }), /candidate|待定|复核|状态/)
  })
})

ok('10.4 挂念新增：无 requestId 也能连续记两条；同 requestId 重发只返回原记录，不重复追加', () => {
  withRoot((root) => {
    const { service } = harness(root, NOW)
    const a = service.addPending({ title: '给花浇水', body: '阳台那盆', clues: '浇花,阳台' })
    const b = service.addPending({ title: '给花浇水', body: '阳台那盆', clues: '浇花,阳台' })
    assert.equal(a.duplicate, false)
    assert.equal(b.duplicate, false)
    assert.notEqual(a.id, b.id)
    assert.match(a.record.sourceEventId, /^ui:/)
  })
})

ok('10.5 挂念新增幂等：相同 requestId 返回 duplicate 原记录，条数不涨', () => {
  withRoot((root) => {
    const { service } = harness(root, NOW)
    const first = service.addPending({ requestId: 'click-123', title: '问问他回家没', body: '下午聊到一半', clues: '回家' })
    const second = service.addPending({ requestId: 'click-123', title: '问问他回家没', body: '重发的同一条', clues: '回家' })
    assert.equal(first.duplicate, false)
    assert.equal(second.duplicate, true)
    assert.equal(second.id, first.id)
    assert.equal(second.record.title, '问问他回家没')
    assert.equal(second.message, '这条挂念刚才已经记下了，没有重复写入。')
    assert.throws(() => service.addPending({ requestId: 'empty-title', title: '   ' }), /title 必填/)
    assert.equal(listPending(root, { status: 'all', limit: 100 }).length, 1)
    const r = service.pending()
    assert.equal(r.open.length, 1)
    assert.equal(r.closed.length, 0)
  })
})

ok('10.5b 挂念账大库存：仍挂着的旧事不被已了结记录挤出，总数真实；幂等不受最近100条限制', () => {
  withRoot((root) => {
    const base = nowDate.getTime()
    const oldOpen = addPending(root, { title: '最老但还挂着', clues: '旧事', sourceEventId: 'ui:old-open' }, { now: new Date(base - 100000000) })
    const first = addPending(root, { title: '很早的请求', sourceEventId: 'ui:first-key' }, { now: new Date(base - 200000000) })
    for (let i = 0; i < 105; i++) {
      const p = addPending(root, { title: '后续挂念 ' + i, sourceEventId: 'bulk:' + i }, { now: new Date(base + i * 1000) })
      closePending(root, { id: p.id, result: '有下文了 ' + i, remember: false }, { now: new Date(base + i * 1000) })
    }
    const view = createMemoryService({ baseCfg: { ...DEFAULT_CONFIG, root }, getCfg: () => ({ ...DEFAULT_CONFIG, root }), setCfg: () => {}, clock: () => nowDate }).pending()
    assert.equal(view.counts.all, 107)
    assert.equal(view.counts.open, 2)
    assert.equal(view.counts.closed, 105)
    assert.equal(view.open.some((p) => p.id === oldOpen.id), true, '最老的 open 不能被 limit 截掉')
    assert.equal(view.open.find((p) => p.id === oldOpen.id).openedAt.length > 0, true)
    assert.equal(listAllPending(root).length, 107)
    assert.equal(openPendingCards(root).length, 2)
    const retry = createMemoryService({ baseCfg: { ...DEFAULT_CONFIG, root }, getCfg: () => ({ ...DEFAULT_CONFIG, root }), setCfg: () => {}, clock: () => nowDate }).addPending({ requestId: 'first-key', title: '重试很早的请求' })
    assert.equal(retry.duplicate, true)
    assert.equal(retry.id, first.id)
    assert.equal(listAllPending(root).length, 107)
  })
})

ok('10.6 挂念回写：默认沉淀候选、remember:false 不沉淀、不能重复关闭', () => {
  withRoot((root) => {
    const { service } = harness(root, NOW)
    const a = service.addPending({ title: '把书还回去', body: '借了朋友的画册', clues: '画册,归还' })
    const closed = service.closePending({ id: a.id, result: '已经还到书店，他也确认收到了' })
    assert.equal(closed.record.status, 'closed')
    assert.match(closed.record.result, /确认收到/)
    assert.ok(closed.candidateId)
    assert.equal(closed.recovered, false)
    assert.match(closed.message, /沉淀了一张候选卡/)
    let allC = listAllCandidates(root)
    assert.equal(allC.length, 1)
    assert.equal(allC[0].source, 'pending')
    assert.equal(allC[0].pendingId, a.id)
    const candidatesBefore = allC.length
    assert.throws(() => service.closePending({ id: a.id, result: '再关一遍' }), /只有 open/)
    assert.equal(listAllCandidates(root).length, candidatesBefore)
    const b = service.addPending({ title: '随手问一句', body: '' })
    const plain = service.closePending({ id: b.id, result: '问过了，不需要记成卡', remember: false })
    assert.equal(plain.candidateId, null)
    assert.equal(plain.candidate, null)
    assert.equal(listAllCandidates(root).length, candidatesBefore)
    const view = service.pending()
    assert.equal(view.open.length, 0)
    assert.equal(view.closed.length, 2)
  })
})

ok('10.7 半成功恢复A：候选已写成而挂念追加失败；重试找回同一张候选，不重复、不丢结果', () => {
  withRoot((root) => {
    const p = addPending(root, { title: '修好漏水龙头', body: '厨房', clues: '龙头', sourceEventId: 'faucet-1' }, { now: nowDate })
    const pendingAbs = path.resolve(root, PATHS.pending)
    const originalAppend = fs.appendFileSync
    let failed = false
    try {
      // 故障注入：只挡「挂念追加」这一笔，前面的读取和候选写入都真实执行。
      fs.appendFileSync = function (target, ...rest) {
        if (path.resolve(String(target)) === pendingAbs) { const e = new Error('模拟磁盘写入失败'); e.code = 'EIO'; throw e }
        return originalAppend.call(fs, target, ...rest)
      }
      try { closePending(root, { id: p.id, result: '垫圈换好了，不漏了' }, { now: nowDate }) }
      catch { failed = true }
    } finally { fs.appendFileSync = originalAppend }
    assert.equal(failed, true, '挂念文件被挡住时回写应报错')
    // 候选已经先落盘
    const orphan = listAllCandidates(root)
    assert.equal(orphan.length, 1)
    assert.equal(orphan[0].pendingId, p.id)
    assert.equal(orphan[0].status, 'candidate')
    assert.match(orphan[0].body, /垫圈换好了/)
    const orphanId = orphan[0].id
    const later = new Date('2026-12-20T10:31:00+08:00')
    const retry = closePending(root, { id: p.id, result: '垫圈换好了，不漏了' }, { now: later })
    assert.equal(retry.recovered, true)
    assert.equal(retry.candidateId, orphanId)
    assert.equal(retry.candidate.id, orphanId)
    assert.equal(retry.record.status, 'closed')
    assert.equal(retry.record.candidateId, orphanId)
    assert.equal(retry.record.result, '垫圈换好了，不漏了')
    assert.equal(listAllCandidates(root).length, 1)
    const closed = listPending(root, { status: 'closed', limit: 10 })
    assert.equal(closed.length, 1)
    assert.equal(closed[0].candidateId, orphanId)
    assert.equal(listPending(root, { status: 'open', limit: 10 }).length, 0)
  })
})

ok('10.8 半成功恢复B：候选那一步先失败时挂念保持 open；排除故障后正常关闭只生成一张卡', () => {
  withRoot((root) => {
    const p = addPending(root, { title: '寄出明信片', clues: '明信片', sourceEventId: 'postcard-1' }, { now: nowDate })
    const candFile = path.join(root, 'candidates', `${String(toLocalIso(nowDate)).slice(0, 10)}.jsonl`)
    const originalAppend = fs.appendFileSync
    let failed = false
    try {
      // 故障注入：候选这一步就失败，挂念文件本身完全正常、仍可读仍是 open。
      fs.appendFileSync = function (target, ...rest) {
        if (path.resolve(String(target)) === path.resolve(candFile)) { const e = new Error('模拟候选写入失败'); e.code = 'EIO'; throw e }
        return originalAppend.call(fs, target, ...rest)
      }
      try { closePending(root, { id: p.id, result: '已经投进邮筒' }, { now: nowDate }) }
      catch { failed = true }
    } finally { fs.appendFileSync = originalAppend }
    assert.equal(failed, true)
    assert.equal(listPending(root, { status: 'open', limit: 10 }).length, 1)
    assert.equal(listAllCandidates(root).length, 0)
    const done = closePending(root, { id: p.id, result: '已经投进邮筒' }, { now: nowDate })
    assert.equal(done.record.status, 'closed')
    assert.equal(done.recovered, false)
    assert.equal(listAllCandidates(root).length, 1)
    assert.equal(listPending(root, { status: 'open', limit: 10 }).length, 0)
  })
})

ok('10.9 运行与设置：状态实时读闭包；设置写入即改 getCfg 同一份值，单项恢复/全部恢复都回到初始', () => {
  withRoot((root) => {
    const h = harness(root, NOW)
    let st = h.service.status()
    assert.equal(st.dataRoot, root)
    assert.equal(st.expectedSchemaVersion, 1)
    assert.equal(st.automation.reviewGapHours, 6)
    assert.equal(st.automation.lastAutoRecallAt, NOW)
    let settings = h.service.settings()
    assert.equal(settings.rows.length, 19)
    assert.equal(settings.rows.find((r) => r.key === 'reviewGapHours').group, 'control')
    assert.equal(settings.rows.find((r) => r.key === 'recallTopK').group, 'recall')
    assert.equal(settings.rows.find((r) => r.key === 'useCap').group, 'weight')
    assert.equal(settings.rows.find((r) => r.key === 'autoIndex').group, 'advanced')
    const s1 = h.service.setSetting({ key: 'reviewGapHours', value: '8' })
    assert.equal(h.getCfg().reviewGapHours, 8)
    assert.equal(s1.effective.reviewGapHours, 8)
    assert.equal(s1.overrides.reviewGapHours, 8)
    assert.equal(h.service.status().automation.reviewGapHours, 8)
    assert.match(s1.message, /立即生效/)
    h.service.setSetting({ key: 'autoRecall', value: 'false' })
    assert.equal(h.getCfg().autoRecall, false)
    h.service.setSetting({ key: 'eveningHour', value: '23' })
    assert.equal(h.getCfg().eveningHour, 23)
    assert.throws(() => h.service.setSetting({ key: 'noSuchKey', value: '1' }), /不可调项/)
    assert.throws(() => h.service.setSetting({ key: 'recallTopK', value: '999' }), /超出范围/)
    assert.equal(h.getCfg().recallTopK, 6)
    const r1 = h.service.resetSetting({ key: 'reviewGapHours' })
    assert.equal(h.getCfg().reviewGapHours, 6)
    assert.equal(Object.prototype.hasOwnProperty.call(r1.overrides, 'reviewGapHours'), false)
    assert.equal(h.getCfg().autoRecall, false, '单项恢复不能影响其他覆盖')
    const rAll = h.service.resetSettings()
    assert.deepEqual(rAll.overrides, {})
    assert.equal(h.getCfg().autoRecall, true)
    assert.equal(h.getCfg().eveningHour, 22)
    assert.equal(h.service.status().automation.autoRecall, true)
  })
})

ok('10.10 运行状态：间隔复核资格按 8 小时基线计算，候选出现后就能算最早唤醒时间', () => {
  withRoot((root) => {
    const h = harness(root, NOW)
    h.service.setSetting({ key: 'reviewGapHours', value: '8' })
    writeNewFile(root, 'logs/automation-state.json', JSON.stringify({ version: 1, lastConversationAt: '2026-12-19T16:00:00.000Z', lastGapWakeAt: null, lastGapWakeForConversationAt: null, lastError: null }))
    let g = h.service.status().automation.gap
    assert.equal(g.enabled, true)
    assert.equal(g.eligibleAt, null)
    assert.match(g.reason, /没有待复核候选/)
    addCandidate(root, { id: 'cand-gap', eventId: 'eg', title: '候选', body: '正文', createdAt: NOW })
    g = h.service.status().automation.gap
    assert.equal(g.eligibleAt, '2026-12-20T00:00:00.000Z')
    assert.equal(g.ready, true)
    h.service.setSetting({ key: 'reviewGapHours', value: '0' })
    g = h.service.status().automation.gap
    assert.equal(g.enabled, false)
    assert.match(g.reason, /已关闭/)
  })
})

async function callApi(service, method, apiPath, { body, headers = {}, rawBody } = {}) {
  const payload = rawBody !== undefined ? rawBody : (body === undefined ? null : JSON.stringify(body))
  const req = Readable.from(payload === null ? [] : [Buffer.from(payload)])
  req.method = method
  req.url = API_PREFIX + apiPath
  req.headers = { host: '127.0.0.1:61579', ...headers }
  const res = {
    statusCode: 0, headers: {}, writableEnded: false,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v },
    end(text) { this.body = text; this.writableEnded = true },
  }
  await handleMemoryApi(req, res, service)
  return { status: res.statusCode, headers: res.headers, json: res.body ? JSON.parse(res.body) : null }
}

await okAsync('10.11 HTTP 接口：GET 只读映射；POST 必须同源+自定义头，坏 JSON/未知路径/方法返回清楚错误', async () => {
  await withRoot(async (root) => {
    const { service } = harness(root, NOW)
    addAnchor(root, { id: 'a1', title: '樱桃测试台', weight: 4, topic: '记忆测试', createdAt: NOW, clues: ['樱桃', '测试台'], body: '正文' })
    const before = snapshot(root)
    for (const n of ['status', 'library', 'inbox', 'pending', 'settings']) {
      const r = await callApi(service, 'GET', '/' + n)
      assert.equal(r.status, 200)
      assert.equal(r.json.ok, true)
      assert.equal(r.headers['x-content-type-options'], 'nosniff')
      assert.equal(r.headers['cache-control'], 'no-store')
    }
    const overview = await callApi(service, 'GET', '/library/overview')
    assert.equal(overview.status, 200)
    assert.equal(overview.json.data.counts.total, 1)
    assert.equal(overview.json.data.recent[0].title, '樱桃测试台')
    assert.equal(Object.prototype.hasOwnProperty.call(overview.json.data.recent[0], 'body'), false)
    const onePage = await callApi(service, 'GET', '/library?q=' + encodeURIComponent('樱桃') + '&page=1&pageSize=1&sort=recent')
    assert.equal(onePage.status, 200)
    assert.equal(onePage.json.data.total, 1)
    assert.equal(onePage.json.data.pageCount, 1)
    assert.equal(onePage.json.data.cards.length, 1)
    assert.equal(Object.prototype.hasOwnProperty.call(onePage.json.data.cards[0], 'body'), false)
    const detail = await callApi(service, 'GET', '/library/card?id=a1')
    assert.equal(detail.status, 200)
    assert.equal(detail.json.data.card.title, '樱桃测试台')
    assert.match(detail.json.data.card.body, /正文/)
    const missingDetail = await callApi(service, 'GET', '/library/card?id=missing')
    assert.equal(missingDetail.status, 400)
    assert.equal(missingDetail.json.ok, false)
    assert.match(missingDetail.json.error, /没有找到这张卡/)
    assert.equal((await callApi(service, 'GET', '/nope')).status, 404)
    assert.equal((await callApi(service, 'DELETE', '/status')).status, 405)
    assert.deepEqual(snapshot(root), before, 'GET 与坏请求不应写盘')
    const same = { origin: 'http://127.0.0.1:61579', 'x-yu-memory-ui': '1', 'content-type': 'application/json' }
    assert.equal((await callApi(service, 'POST', '/preview', { body: { query: '樱桃' } })).status, 403, '缺自定义头')
    assert.equal((await callApi(service, 'POST', '/preview', { body: { query: '樱桃' }, headers: { ...same, origin: 'http://evil.example' } })).status, 403, '跨站 Origin')
    assert.equal((await callApi(service, 'POST', '/preview', { rawBody: '{not-json', headers: same })).status, 400)
    assert.equal((await callApi(service, 'POST', '/nope', { body: {}, headers: same })).status, 404)
    const preview = await callApi(service, 'POST', '/preview', { body: { query: '樱桃测试台' }, headers: same })
    assert.equal(preview.status, 200)
    assert.equal(preview.json.data.readOnly, true)
    assert.equal(preview.json.data.top[0].card.id, 'a1')
    assert.deepEqual(snapshot(root), before, 'HTTP 预览也不得写盘')
    const added = await callApi(service, 'POST', '/pending/add', { body: { requestId: 'r-http-1', title: '从网页记一条挂念', body: '验证' }, headers: same })
    assert.equal(added.status, 200)
    assert.equal(added.json.data.duplicate, false)
    const again = await callApi(service, 'POST', '/pending/add', { body: { requestId: 'r-http-1', title: '重发' }, headers: same })
    assert.equal(again.json.data.duplicate, true)
    assert.equal(again.json.data.id, added.json.data.id)
    const closed = await callApi(service, 'POST', '/pending/close', { body: { id: added.json.data.id, result: '网页端也接通了' }, headers: same })
    assert.equal(closed.status, 200)
    assert.equal(closed.json.data.record.status, 'closed')
    const set = await callApi(service, 'POST', '/settings/set', { body: { key: 'reviewGapHours', value: '7' }, headers: same })
    assert.equal(set.json.data.effective.reviewGapHours, 7)
    assert.match(set.json.data.message, /立即生效/)
    const hookSet = service.setSetting({ key: 'recallHook', value: 'false' })
    assert.match(hookSet.message, /重载|重启/)
    const c = await callApi(service, 'POST', '/inbox/drop', { body: { candidateId: 'missing', reason: 'x' }, headers: same })
    assert.equal(c.status, 400)
    assert.equal(c.json.ok, false)
    assert.match(c.json.error, /找不到|没有|候选|待/)
  })
})

await okAsync('10.12 插件安装：DSH webServer.register 收到 /yu-memory-api 前缀并在卸载时释放；无服务时安全降级', async () => {
  const calls = []
  let disposed = 0
  const ctx = {
    get(name) {
      assert.equal(name, 'webServer')
      return { register(def) { calls.push(def); return () => { disposed++ } } }
    },
    effect(fn) { const cleanup = fn(); assert.equal(typeof cleanup, 'function'); cleanup() },
  }
  const info = installWebApi(ctx, {})
  assert.equal(info.installed, true)
  assert.equal(info.prefix, API_PREFIX)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/yu-memory-api')
  assert.equal(calls[0].kind, 'prefix')
  assert.equal(typeof calls[0].handler, 'function')
  assert.equal(disposed, 1)
  const bad = installWebApi({ get() { return null } }, {})
  assert.equal(bad.installed, false)
  assert.match(bad.reason, /webServer/)
  await Promise.resolve()
})

await okAsync('10.12b 冷启动就绪顺序：webServer 暂不可用时局部 inject 等待，服务出现后自动挂载并只保留一条路由', async () => {
  const reports = []
  const injections = []
  const calls = []
  const cleanups = []
  const root = {
    get() { return null },
    inject(deps, callback) {
      injections.push({ deps, callback })
      return () => {}
    },
  }
  const pendingInfo = installWebApiWhenReady(root, {}, (info) => reports.push(info))
  assert.equal(injections.length, 1)
  assert.deepEqual(injections[0].deps, ['webServer'])
  assert.equal(typeof injections[0].callback, 'function')
  assert.equal(pendingInfo.pending, true)
  assert.equal(pendingInfo.installed, false)
  assert.match(pendingInfo.reason, /webServer/)
  // 此时没有 webServer：没有提前注册，也不阻碍插件的其他工具继续工作。
  assert.equal(calls.length, 0)
  const ready = {
    get(name) {
      assert.equal(name, 'webServer')
      return { register(def) { calls.push(def); return () => { cleanups.push('disposed') } } }
    },
    effect(fn) { const cleanup = fn(); cleanups.push(cleanup) },
  }
  injections[0].callback(ready)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/yu-memory-api')
  assert.equal(reports.at(-1).installed, true)
  assert.equal(reports.at(-1).prefix, '/yu-memory-api')
  // 随 webServer 子上下文销毁释放路由，不是全局常驻。
  assert.equal(cleanups.length, 1)
  assert.equal(typeof cleanups[0], 'function')
  cleanups[0]()
  assert.deepEqual(cleanups.slice(1), ['disposed'])
  // 服务已就绪时立即同步挂载，不无故等待。
  const direct = []
  const readyNow = {
    get() { return { register(def) { direct.push(def); return () => {} } } },
    effect(fn) { fn()() },
    inject() { throw new Error('不应在服务已就绪时再排队') },
  }
  const info = installWebApiWhenReady(readyNow, {})
  assert.equal(info.installed, true)
  assert.equal(direct.length, 1)
})

await okAsync('10.13 客户端模块：无 JSX 构建依赖，向 DSH 注册左侧入口与主面板，接口只走同源 /yu-memory-api', async () => {
  let captured = null
  const oldWindow = globalThis.window
  try {
    globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
    const url = pathToFileURL(path.resolve(import.meta.dirname, '../client.js')).href + '?t=' + Date.now()
    await import(url)
  } finally {
    if (oldWindow === undefined) delete globalThis.window
    else globalThis.window = oldWindow
  }
  assert.ok(captured, '模块应通过 window.__ModuleLoader__.load 注册')
  assert.equal(captured.id, 'dsh-yu-memory-core')
  assert.equal(typeof captured.factory, 'function')
  const stub = new Proxy({ createElement: () => null, Component: class { constructor(props) { this.props = props } } }, { get(t, k) { return k in t ? t[k] : () => {} } })
  const mod = captured.factory((name) => { if (name === 'react') return stub; throw new Error('unexpected require ' + name) })
  assert.deepEqual(mod.inject, ['slots'])
  // 首次使用指引：纯静态六页，只在浏览器本地记“已读”，不碰记忆库。
  const guidePages = mod.__test && mod.__test.GUIDE_PAGES
  assert.equal(Array.isArray(guidePages), true)
  assert.equal(guidePages.length, 6)
  assert.deepEqual(guidePages.map((p) => p.id), ['hello', 'memory', 'bounds', 'rooms', 'quiet', 'beta'])
  assert.equal(new Set(guidePages.map((p) => p.id)).size, 6)
  assert.equal(guidePages.every((p) => p.title && p.lead && p.points.length >= 2 && p.note && p.label), true)
  assert.equal(mod.__test.GUIDE_KEY, 'ymc:onboarding:v1')
  assert.equal(mod.__test.GUIDE_EVENT, 'ymc:open-onboarding')
  assert.match(JSON.stringify(guidePages), /不会擅自入馆/)
  assert.match(JSON.stringify(guidePages), /不要.*密码|不要放密码|密码、身份凭证/)
  assert.match(JSON.stringify(guidePages), /旧卡也能在图书馆里修订、归档或退役/)
  assert.match(JSON.stringify(guidePages), /豁免标记的核心记忆只随插件结构升级/)
  const guideText = guidePages.map((p) => [p.title, p.lead, ...p.points.map((v) => v.title + v.text), p.note].join('')).join('')
const testTokens = [process.env.USERNAME || '', 'D:\\real-user-memory', 'cand-202612', 'pend-202612'].filter((x) => x.length >= 7)
  assert.equal(testTokens.some((x) => guideText.includes(x)), false, '给朋友的欢迎信不能夹带本机真实记忆内容或私有路径')
  // 星图滚轮缩放：纯函数验证以指针为锚点、倍率/上下限、行模式换算；页面级滚轮不被全局劫持。
  const wheel = mod.__test && mod.__test.starWheelView
  assert.equal(typeof wheel, 'function')
  const baseView = { zoom: 1, panX: 0, panY: 0 }
  const zoomIn = wheel(baseView, 1000, 600, 750, 400, -100, 0)
  assert.ok(zoomIn.changed && zoomIn.zoom > 1 && zoomIn.zoom <= 1.28)
  const worldDx = (750 - 500 - baseView.panX) / baseView.zoom
  const worldDy = (400 - 300 - baseView.panY) / baseView.zoom
  assert.ok(Math.abs(500 + zoomIn.panX + worldDx * zoomIn.zoom - 750) < 1e-9, '横向指针锚点应保持在原屏幕位置')
  assert.ok(Math.abs(300 + zoomIn.panY + worldDy * zoomIn.zoom - 400) < 1e-9, '纵向指针锚点应保持在原屏幕位置')
  assert.ok(zoomIn.panX < 0 && zoomIn.panY < 0, '向光标处放大时画布中心应向相反方向挪动')
  const zoomOut = wheel(baseView, 1000, 600, 750, 400, 100, 0)
  assert.ok(zoomOut.changed && zoomOut.zoom < 1 && zoomOut.zoom >= 0.8)
  assert.ok(zoomOut.panX > 0 && zoomOut.panY > 0)
  const lineMode = wheel(baseView, 1000, 600, 500, 300, -3, 1)
  const linePixel = wheel(baseView, 1000, 600, 500, 300, -48, 0)
  assert.ok(Math.abs(lineMode.zoom - linePixel.zoom) < 1e-12, '行滚动要换算成像素滚动')
  assert.equal(wheel(baseView, 1000, 600, 500, 300, 0, 0), null)
  const atMax = wheel({ zoom: 2.4, panX: 0, panY: 0 }, 1000, 600, 500, 300, -100, 0)
  assert.equal(atMax.changed, false)
  assert.equal(atMax.zoom, 2.4)
  const atMin = wheel({ zoom: 0.8, panX: 0, panY: 0 }, 1000, 600, 500, 300, 100, 0)
  assert.equal(atMin.changed, false)
  assert.equal(atMin.zoom, 0.8)
  const regs = []
  const injected = []
  mod.apply({ slots: { inject(name, fn) { injected.push(name); fn() }, register(meta, comp) { regs.push({ meta, comp }); return () => {} } } })
  assert.deepEqual(injected.sort(), ['main', 'shell.overlay', 'sidebar.panellist'])
  assert.equal(regs.every((r) => typeof r.comp === 'function'), true)
  const main = regs.find((r) => r.meta.name === 'main')
  assert.equal(main.meta.key, 'yu-memory-core')
  const side = regs.find((r) => r.meta.name === 'sidebar.panellist')
  assert.equal(side.meta.label, '记忆核心')
  const overlay = regs.find((r) => r.meta.name === 'shell.overlay')
  assert.ok(overlay, '首次使用指引应挂在全局 shell.overlay，而不是记忆图书馆页内')
  assert.equal(overlay.meta.id, 'yu-memory-core-onboarding')
  assert.equal(typeof overlay.comp, 'function')
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../client.js'), 'utf8')
  // overlay 位于 DSH 单独浮层容器：必须自己携带样式，且不能用只作用于 .ymc-root 后代的选择器做盒模型前提。
  assert.match(src, /className: 'ymc-ob-backdrop', role: 'presentation' \}[\s\S]{0,180}h\('style', null, CSS\)/)
  assert.match(src, /\.ymc-ob-backdrop,\.ymc-ob-backdrop \*\{box-sizing:border-box\}/)
  assert.match(src, /\.ymc-ob-card\{[^}]*overflow:hidden/)
  assert.match(src, /\.ymc-ob-content\{flex:1;min-height:0;overflow-y:auto/)
  assert.match(src, /\.ymc-ob-nav\{flex:none;display:flex/)
  assert.match(src, /\/yu-memory-api/)
  assert.match(src, /x-yu-memory-ui/)
  assert.equal(src.includes('<iframe'), false)
  assert.match(src, /aria-pressed/)
  assert.match(src, /ymc-settings-fold/)
  assert.match(src, /ymc-inbox-main[\s\S]{0,500}hidden: c\.id !== selected\.id/)
  assert.match(src, /item\.openedAt \|\| item\.createdAt \|\| item\.at/)
  assert.match(src, /pendingRequestId/)
  assert.match(src, /aria-required/)
  assert.match(src, /setInterval\(\(\) => \{ status\.reload\(\); settings\.reload\(\) \}, 30000\)/)
  assert.match(src, /const errs = \{\}/)
  assert.match(src, /aria-invalid/)
  assert.match(src, /dirtyDrafts\.current\[key\] = true/)
  assert.match(src, /String\(draft\)\.trim\(\) !== server/)
  assert.match(src, /className: 'ymc-panels'/)
  assert.match(src, /hidden: tab !== key/)
  for (const id of ['section', 'tag', 'source', 'useWhen', 'notWhen', 'tone', 'topic', 'scene', 'clues', 'exempt', 'dropReason']) {
  assert.ok(src.includes("id: fid('" + id + "')"), '复核控件应有稳定 id 以便关联提示和错误：' + id)
  }
  assert.match(src, /error: titleError[\s\S]{0,500}id: 'ymc-pending-title'/)
  assert.match(src, /error: resultError[\s\S]{0,500}id: 'ymc-pending-result'/)
  assert.match(src, /setTitleError\('先写一句还挂着什么。'\)/)
  assert.match(src, /setResultError\('把结果或下文写一句，才算有始有终。'\)/)
  assert.match(src, /className: 'ymc-field-error', id: errorId, role: 'alert'/)
  // 图书馆目录化：首页只取概览，翻目录才带分页参数取摘要，点开某张卡才按 id 取全文。
  assert.match(src, /function useResource\(path, version\)/)
  assert.match(src, /useResource\('\/library\/overview', version\)/)
  assert.match(src, /const catalogPath = wantsCatalog && !active \? '\/library\?' \+ params\.toString\(\) : null/)
  assert.match(src, /params\.set\('page', String\(page\)\)/)
  assert.match(src, /params\.set\('pageSize', String\(pageSize\)\)/)
  assert.match(src, /useResource\(id \? '\/library\/card\?id=' \+ encodeURIComponent\(id\) : null, version\)/)
  assert.match(src, /className: 'ymc-overview-cta'/)
  assert.match(src, /className: 'ymc-topic-tile'/)
  assert.match(src, /className: 'ymc-page-num'/)
  assert.match(src, /function pageLinks\(current, total\)/)
  assert.match(src, /\[12, 24, 48\]\.map\(\(n\) => h\('option'/)
  assert.match(src, /selectedId \? h\(CardDialog, \{ id: selectedId, version, notify, bump, onClose: \(\) => setSelectedId\(null\) \}\) : null/)
  // 星图滚轮缩放只能由画布自己的非被动监听器消费；移出画布不拦截页面滚动。
  assert.match(src, /function starWheelView\(view, rectW, rectH, clientX, clientY, deltaY, deltaMode = 0\)/)
  assert.match(src, /wrap\.addEventListener\('wheel', onWheel, \{ passive: false \}\)/)
  assert.match(src, /return \(\) => wrap\.removeEventListener\('wheel', onWheel\)/)
  assert.match(src, /const onWheel = \(e\) => \{[\s\S]{0,700}e\.preventDefault\(\)[\s\S]{0,160}e\.stopPropagation\(\)/)
  assert.equal(src.includes("window.addEventListener('wheel'"), false, '不能注册全局滚轮监听')
  assert.equal(src.includes("document.addEventListener('wheel'"), false, '不能注册文档级滚轮监听')
  assert.match(src, /className: 'ymc-sky-zoom-read'/)
  assert.ok(src.includes("'aria-label': '当前缩放 ' + zoomReadout + '%'"))
  assert.match(src, /\{ zoom: next\.zoom, panX: next\.panX, panY: next\.panY \}/)
  // v0.14 舒展版：星域给足留白，全景只常驻大主题名，小星域放大/搜索/悬停时才显名。
  const buildStarLayout = mod.__test && mod.__test.buildStarLayout
  assert.equal(typeof buildStarLayout, 'function')
  const topicCounts = [['事件', 197], ['偏好', 54], ['知识', 49], ['重要时刻', 23], ['人格', 17], ['用户', 15], ['承诺', 7], ['光照', 3], ['系统/规则', 3], ['编码', 2], ['沟通', 2], ['关系', 2], ['绘画/设定图', 2], ['记忆核心', 2], ['雷点', 2], ['架构', 1], ['教训', 1], ['系统/能力', 1], ['压缩', 1], ['主题群一', 1], ['design', 1], ['structure', 1], ['web', 1], ['windows', 1], ['Windows', 1]]
  let starSeq = 0
  const starCards = []
  for (const [topic, count] of topicCounts) {
    for (let i = 0; i < count; i++, starSeq++) starCards.push({ id: 'spacious-' + starSeq, title: '星图样本 ' + starSeq, topic, kind: starSeq % 5 === 0 ? 'knowledge' : 'anchor', weight: 1 + (starSeq % 5), used: starSeq % 7 === 0 ? 1 : 0 })
  }
  const spacious = buildStarLayout(starCards)
  assert.equal(spacious.W, 1500)
  assert.equal(spacious.H, 1000)
  assert.equal(spacious.clusters.length, 25)
  assert.equal(spacious.stars.length, 390)
  // v0.24.1 星核不再叠成一颗：任何主题里任意两颗星的最小间距都要守住，同时保持确定性。
  const starCoreGap = mod.__test.STAR_CORE_GAP
  const spreadStarCores = mod.__test.spreadStarCores
  assert.equal(starCoreGap, 8)
  assert.equal(typeof spreadStarCores, 'function')
  for (const c of spacious.clusters) {
    for (let i = 0; i < c.stars.length; i++) {
      for (let j = i + 1; j < c.stars.length; j++) {
        const d = Math.hypot(c.stars[i].x - c.stars[j].x, c.stars[i].y - c.stars[j].y)
        assert.ok(d >= starCoreGap - 0.001, `${c.name} 的两颗星挤在一起：${d.toFixed(3)} < ${starCoreGap}`)
      }
    }
  }
  const seedPoints = [
    { id: 'same-a', x: 10, y: 10 }, { id: 'same-b', x: 10, y: 10 },
    { id: 'near-c', x: 10.8, y: 10.2 }, { id: 'near-d', x: 12, y: 9 }, { id: 'near-e', x: 11, y: 12 },
    { id: 'far-f', x: 420, y: 310 },
  ]
  const spreadOnce = spreadStarCores(seedPoints.map((p) => ({ ...p })))
  const spreadTwice = spreadStarCores(seedPoints.map((p) => ({ ...p })))
  assert.deepEqual(spreadOnce, spreadTwice, '同一组星每次疏散到同一位置，不靠随机或时间')
  for (let i = 0; i < spreadOnce.length; i++) {
    for (let j = i + 1; j < spreadOnce.length; j++) {
      assert.ok(Math.hypot(spreadOnce[i].x - spreadOnce[j].x, spreadOnce[i].y - spreadOnce[j].y) >= starCoreGap - 0.001)
    }
  }
  assert.deepEqual(spreadOnce[5], seedPoints[5], '本来就不挤的星原位不动')
  for (const p of spreadOnce.slice(0, 5)) assert.ok(Math.hypot(p.x - 11, p.y - 10.4) < 12, '只在原位置附近轻推，不被甩到别的星域')
  assert.match(src, /function spreadStarCores\(points\)/)
  assert.match(src, /const STAR_CORE_GAP = 8/)
  assert.match(src, /if \(dist >= gap\) continue/)
  assert.match(src, /const push = \(gap - dist\) \* 0\.5/)
  assert.match(src, /c\.stars = spreadStarCores\(points\)/)
  const biggest = spacious.clusters[0]
  const second = spacious.clusters[1]
  assert.equal(biggest.count, 197)
  assert.ok(Math.abs(biggest.cloudR - (18.5 * Math.sqrt(197) + 8)) < 1e-9)
  assert.ok(biggest.cloudR * 2.15 > 550, '事件大星域要给光晕外沿留出柔软空间')
  const fitWide = Math.min((1172 - 24) / spacious.W, (812 - 14) / spacious.H)
  assert.ok(biggest.cloudR * fitWide > 200, '宽屏下最大星域半径要超过200px，不能仍挤成一团')
  assert.ok(second.cloudR * fitWide > 105)
  for (let i = 0; i < spacious.clusters.length; i++) {
    for (let j = i + 1; j < spacious.clusters.length; j++) {
      const a = spacious.clusters[i]
      const b = spacious.clusters[j]
      assert.ok(Math.hypot(a.cx - b.cx, a.cy - b.cy) >= a.cloudR + b.cloudR, '两个星域的光晕外沿不能叠在一起：' + a.name + '/' + b.name)
    }
  }
  const eventRadii = spacious.stars.filter((s) => s.topic === '事件').map((s) => Math.hypot(s.x - biggest.cx, s.y - biggest.cy))
  assert.ok(Math.max(...eventRadii) <= biggest.cloudR * 1.04 + 1e-9)
  assert.match(src, /const showLabel = c\.count >= 3 \|\| zoom >= 1\.1 \|\| \(!!active && anyMatch\) \|\| hotHere/)
  assert.match(src, /height:clamp\(540px,78vh,920px\);min-height:540px/)
  // v0.15.2 夜间亮度收敛：普通星不再颗颗高亮；权重只保留温和梯度，悬停与真实 used 仍能突出。
  const coreAlpha = mod.__test.starCoreAlpha
  assert.equal(typeof coreAlpha, 'function')
  assert.ok(Math.abs(coreAlpha(1) - 0.54) < 1e-12)
  assert.ok(Math.abs(coreAlpha(3) - 0.66) < 1e-12)
  assert.ok(Math.abs(coreAlpha(5) - 0.78) < 1e-12)
  assert.ok(coreAlpha(5) - coreAlpha(1) < 0.3, '权重只形成温和的亮度台阶，不能从暗星一下跳到白炽')
  assert.ok(coreAlpha(3) < 0.70, '普通三星常态发光要明显低于旧版约0.94，避免颗颗抢眼')
  assert.match(src, /const tw = calm \? 0\.94 : 0\.88 \+ 0\.12/)
  assert.match(src, /starCoreAlpha\(w\) \* tw \* starLight \* \(isHot \? 1 \+ 0\.28 \* haloMix : 1 \+ 0\.42 \* haloLift\)/)
  assert.match(src, /starCoreAlpha\(w\) \* tw \* dim \* \(activeOn && active \? 1\.12 : 1\)/)
  assert.match(src, /\(isMatch \? \(active \? 1\.22 : 1\) : 0\.10\) \* starCoreAlpha\(w\)/)
  // 悬停邻星：只点亮与悬停星有直接连线的星，不扩到第二跳；描出的线也都直接连着悬停星。
  const starHoverHalo = mod.__test && mod.__test.starHoverHalo
  assert.equal(typeof starHoverHalo, 'function')
  const bigHalo = starHoverHalo(biggest, biggest.stars[0].id)
  const bigIndex = new Map(biggest.stars.map((s, i) => [s.id, i]))
  const firstDegree = biggest.edges.filter(([a, b]) => a === 0 || b === 0).length
  assert.equal(bigHalo.near.size, firstDegree + 1)
  assert.equal(bigHalo.edges.length, firstDegree)
  assert.equal(bigHalo.near.get(biggest.stars[0].id), 1)
  assert.ok(bigHalo.edges.length >= 1)
  for (const edge of bigHalo.edges) {
    assert.ok(edge.a.id === biggest.stars[0].id || edge.b.id === biggest.stars[0].id, '只能描出直接连着悬停星的线')
    assert.ok(bigHalo.near.has(edge.a.id) && bigHalo.near.has(edge.b.id))
    assert.ok(edge.a.topic === '事件' && edge.b.topic === '事件')
    assert.equal(edge.strength, 0.82)
  }
  for (const s of spacious.stars) {
    const c = spacious.clusters.find((x) => x.name === s.topic)
    const i = c.stars.findIndex((x) => x.id === s.id)
    const adjacent = new Set(c.edges.filter(([a, b]) => a === i || b === i).map(([a, b]) => (a === i ? b : a)))
    const h = starHoverHalo(c, s.id)
    assert.ok(h)
    assert.equal(h.near.get(s.id), 1)
    assert.equal(h.near.size, adjacent.size + 1, '只包含悬停星和它的直接邻星，不补第二跳')
    assert.equal(h.edges.length, adjacent.size)
    for (const edge of h.edges) {
      assert.ok(edge.a.id === s.id || edge.b.id === s.id, '只描直接从悬停星出发的线')
      assert.ok(h.near.has(edge.a.id) && h.near.has(edge.b.id))
    }
  }
  const singleton = spacious.clusters.find((c) => c.count === 1)
  const lonely = starHoverHalo(singleton, singleton.stars[0].id)
  assert.equal(lonely.near.size, 1)
  assert.equal(lonely.edges.length, 0)
  assert.equal(starHoverHalo(biggest, 'not-a-star'), null)
  assert.match(src, /function starHoverHalo\(cluster, focusId\)/)
  assert.equal(/maxNear|0\.52/.test(src), false, '不能残留补下一跳或较远的第二层系数')
  assert.match(src, /const age = starClamp\(\(ms - halo\.since\) \/ 240, 0, 1\)/)
  assert.match(src, /haloMix = calm \? 1 : age \* age \* \(3 - 2 \* age\)/)
  assert.match(src, /if \(hot && hotCluster && !active\)/)
  assert.match(src, /const haloLift = [^\n]+haloMix/)
  assert.match(src, /for \(const pass of \[\{ w: 5\.0 \* Math\.sqrt\(zoom\), a: 0\.12 \}, \{ w: 1\.35 \* Math\.sqrt\(zoom\), a: 0\.55 \}\]\)/)
  assert.match(src, /if \(haloLift > 0\)[\s\S]{0,260}const haloAura = starSprite\(s\.card\.kind, w, true\)[\s\S]{0,160}starClamp\(0\.58 \* haloLift \* starLight, 0, 1\)/)
  assert.match(src, /\(sprite\.size \+ \(isHot \? 2\.8 \* haloMix : 0\) \+ 2\.6 \* haloLift\)/)
  // v0.19.0 主题近景的星光流动：只在已聚焦的主题里，让少量柔光沿本来就存在的连线滑过；不新造关系、不撒粒子。
  const starFlowPlan = mod.__test && mod.__test.starFlowPlan
  const starFlowAt = mod.__test && mod.__test.starFlowAt
  assert.equal(typeof starFlowPlan, 'function')
  assert.equal(typeof starFlowAt, 'function')
  for (const c of spacious.clusters) {
    const plan = starFlowPlan(c)
    const limit = Math.min(6, Math.max(1, Math.round(Math.log2(c.stars.length + 1))))
    assert.ok(Array.isArray(plan))
    assert.ok(plan.length <= limit, c.name + ' 的流光不能超过克制上限')
    if (c.edges.length === 0) assert.equal(plan.length, 0)
    else assert.ok(plan.length >= 1, c.name + ' 有真实连线就应有一两粒柔光')
    const touch = new Map()
    for (const flow of plan) {
      assert.ok(Number.isInteger(flow.a) && Number.isInteger(flow.b) && flow.a !== flow.b)
      assert.ok(c.edges.some(([a, b]) => a === flow.a && b === flow.b), '流光只能沿着原本画出的连线，不能新增关系')
      assert.ok(flow.phase >= 0 && flow.phase < 1)
      assert.ok(flow.period >= 3300 && flow.period <= 4800)
      assert.ok(flow.duty > 0 && flow.duty < 1)
      assert.deepEqual(flow.rgb, c.stars[flow.a].card.kind === 'knowledge' ? [158, 212, 255] : [255, 216, 148], '柔光继承起点星的真实冷暖，不另造颜色')
      touch.set(flow.a, (touch.get(flow.a) || 0) + 1)
      touch.set(flow.b, (touch.get(flow.b) || 0) + 1)
    }
    assert.ok([...touch.values()].every((n) => n <= 2), '流光要分散在星团各处，不能全挤在一颗星上')
    assert.deepEqual(starFlowPlan(c), plan, '同一份布局的流光计划必须稳定可重现')
  }
  assert.equal(starFlowPlan(spacious.clusters.find((c) => c.count === 1)).length, 0)
  assert.deepEqual(starFlowPlan(null), [])
  assert.equal(new Set(spacious.clusters[0].flows.map((f) => f.a + '-' + f.b)).size, spacious.clusters[0].flows.length)
  const sampleFlow = spacious.clusters[0].flows[0]
  const samplePeriod = sampleFlow.period
  assert.equal(starFlowAt(sampleFlow, samplePeriod * (1 - sampleFlow.phase)), null, '出发的一刻还没有光，淡入不是硬弹出')
  const midFlow = starFlowAt(sampleFlow, samplePeriod * (sampleFlow.duty / 2 - sampleFlow.phase + 1))
  assert.ok(midFlow && Math.abs(midFlow.t - 0.5) < 1e-9 && Math.abs(midFlow.alpha - 1) < 1e-9, '行至中点最亮，位置正好落在两星连线正中')
  assert.equal(starFlowAt(sampleFlow, samplePeriod * (sampleFlow.duty - sampleFlow.phase + 1)), null, '到邻星时淡尽，不直接闪灭')
  assert.equal(starFlowAt(sampleFlow, samplePeriod * (sampleFlow.duty + 0.1 - sampleFlow.phase + 1)), null, '两趟之间留安静间隔')
  assert.equal(starFlowAt(null, 1000), null)
  assert.equal(starFlowAt(sampleFlow, NaN), null)
  assert.match(src, /function starFlowPlan\(cluster\)/)
  assert.match(src, /function starFlowAt\(flow, ms\)/)
  assert.match(src, /c\.flows = starFlowPlan\(c\)/)
  assert.match(src, /if \(focusName\) lastFocusRef\.current = focusName/)
  assert.match(src, /const flowName = !calm && !active && focusMix > 0\.015 \? \(focusName \|\| lastFocusRef\.current\) : null/)
  assert.match(src, /const flowCluster = layout\.clusters\.find\(\(c\) => c\.name === flowName\)/)
  assert.match(src, /const x = ax \+ \(bx - ax\) \* spot\.t/)
  assert.match(src, /ctx\.globalCompositeOperation = 'lighter'/)
  assert.match(src, /const glint = starFlowSprite\(flow\.rgb\)/)
  assert.match(src, /if \(!flowName && focusMix <= 0\.015\) lastFocusRef\.current = null/)
  // v0.21.0 总星图的夜航微尘：总览就有缓慢漂移的碎光，是时间线河面同源的冷暖颜色；
  // 只是背景氛围，不是卡片命中项；搜索和近景会主动让位，减弱动效时停在安静的位置。
  const driftAt = mod.__test && mod.__test.starDriftAt
  const driftMotes = mod.__test && mod.__test.starDriftMotes
  assert.equal(typeof driftAt, 'function')
  assert.ok(Array.isArray(driftMotes))
  assert.equal(driftMotes.length, 48, '星图微尘总数要克制，不能撒成满屏噪点')
  assert.equal(new Set(driftMotes.map((m) => [m.x, m.y, m.vx, m.vy, m.phase].join('|'))).size, driftMotes.length)
  const tints = new Map()
  for (const mote of driftMotes) {
    assert.ok(mote.x > 0.01 && mote.x < 0.99 && mote.y > 0.01 && mote.y < 0.99)
    assert.ok(mote.vx > 0, '整体要像受到同一阵夜风的轻推，而不是乱撞')
    assert.ok(Math.hypot(mote.vx, mote.vy) >= 0.0013 && Math.hypot(mote.vx, mote.vy) <= 0.0048)
    assert.ok(mote.wobble >= 4 && mote.wobble <= 14)
    assert.ok(mote.alpha >= 0.24 && mote.alpha <= 0.48, '微尘只是很轻的背景，但要有可察觉的柔光')
    assert.ok([1.4, 1.8, 2.2].includes(mote.size), '微尘用柔核而非白炽星点，尺寸要有层次')
    const start = driftAt(mote, 1160, 812, 0, false)
    const later = driftAt(mote, 1160, 812, 1000, false)
    assert.deepEqual(start, driftAt(mote, 1160, 812, 0, false), '同一时刻的微尘位置必须确定可复现')
    assert.ok(Math.hypot(later.x - start.x, later.y - start.y) > 0.1, '每一粒都要真的在缓慢移动')
    for (const p of [start, later]) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.alpha))
      assert.ok(p.x >= -14 && p.x <= 1174 && p.y >= -14 && p.y <= 826)
      assert.ok(p.alpha >= 0 && p.alpha <= mote.alpha + 1e-12)
      tints.set(p.rgb.join(','), [159, 208, 255].join(',') === p.rgb.join(',') || [221, 204, 239].join(',') === p.rgb.join(',') || [255, 224, 170].join(',') === p.rgb.join(','))
    }
    const calmA = driftAt(mote, 1160, 812, 1000, true)
    const calmB = driftAt(mote, 1160, 812, 9000, true)
    assert.deepEqual(calmA, calmB, '减少动态效果时，微尘不能漂移或闪烁')
    assert.ok(calmA.alpha > 0 && calmA.alpha <= mote.alpha * 0.72 + 1e-12, '安静模式下只保留很轻的静态微尘')
  }
  assert.deepEqual([...tints.keys()].sort(), [[159, 208, 255].join(','), [221, 204, 239].join(','), [255, 224, 170].join(',')].sort(), '微尘沿用时间线的冷蓝、月紫、暖金三色')
  assert.equal(driftAt(null, 1160, 812, 1000, false), null)
  assert.equal(driftAt(driftMotes[0], 0, 812, 1000, false), null)
  assert.equal(driftAt(driftMotes[0], 1160, NaN, 1000, false), null)
  // 绕回时先淡到 0；透明度还看得见的相邻采样之间，不允许瞬移。
  for (const mote of driftMotes) {
    let prev = driftAt(mote, 1160, 812, 0, false)
    for (let t = 250; t <= 120000; t += 250) {
      const cur = driftAt(mote, 1160, 812, t, false)
      assert.ok(cur.alpha >= 0 && cur.alpha <= 1)
      if (prev.alpha > 0.05 && cur.alpha > 0.05) assert.ok(Math.hypot(cur.x - prev.x, cur.y - prev.y) < 3, '可见时微尘只能缓行，不能跳格')
      if (prev.x > 1140 && cur.x < -5) assert.ok(cur.alpha < 0.1, '从右边绕回左边前必须淡出')
      prev = cur
    }
  }
  assert.match(src, /const STAR_DRIFT_MOTES = \(\(\) => \{/)
  assert.match(src, /const STAR_DRIFT_TINTS = \[\[159, 208, 255\], \[221, 204, 239\], \[255, 224, 170\]\]/)
  assert.match(src, /function starDriftAt\(mote, w, h, ms, calm\)/)
  assert.match(src, /function drawStarDrift\(ctx, w, h, time, calm, light\)/)
  assert.match(src, /drawStarDrift\(ctx, cssW, cssH, calm \? 0 : ms, calm, active \? 0\.24 : 1 - 0\.66 \* focusMix\)/)
  assert.match(src, /总览也有呼吸：微尘只在背景里漂；搜索时让位给被照亮的星，进入主题近景时随 focusMix 退到很轻/)
  assert.equal((src.match(/drawStarDrift\(/g) || []).length, 2, '只在星图定义并调用一次，不能误加到时间线或全局层')
  // v0.16.0 点主题名看那片星：纯取景函数只算相机，不碰星位/存储；动画由画布自己的帧循环推进，可被接管和收回。
  const starFocusView = mod.__test && mod.__test.starFocusView
  assert.equal(typeof starFocusView, 'function')
  const focusW = 1160
  const focusH = 812
  const focusFit = Math.min((focusW - 24) / spacious.W, (focusH - 14) / spacious.H)
  const focusTargetR = Math.min(focusW * 0.29, focusH * 0.34)
  const focusEvents = starFocusView(biggest, focusW, focusH, focusFit)
  assert.ok(focusEvents.zoom > 1.3 && focusEvents.zoom < 1.45, '最大星域要轻柔靠近而不是直接顶到最大倍率')
  assert.ok(focusEvents.panX < -400 && focusEvents.panX >= -1300)
  assert.ok(focusEvents.panY < 0 && focusEvents.panY >= -800)
  assert.ok(Math.abs(focusEvents.panX) < 1300 - 1e-6 && Math.abs(focusEvents.panY) < 800 - 1e-6)
  assert.ok(Math.abs((focusW / 2 + focusEvents.panX + (biggest.cx - 750) * focusFit * focusEvents.zoom) - focusW / 2) < 1e-6, '事件中心应落到画布中央')
  assert.ok(Math.abs((focusH / 2 + focusEvents.panY + (biggest.cy - 500) * focusFit * focusEvents.zoom) - focusH / 2) < 1e-6, '事件中心纵向也要居中')
  assert.ok(Math.abs(biggest.cloudR * focusFit * focusEvents.zoom - focusTargetR) < 1e-6, '大星域放大后占据舒服的屏幕半径')
  const focusPref = starFocusView(second, focusW, focusH, focusFit)
  assert.ok(Math.abs(focusPref.zoom - 2.4) < 1e-12, '较小星域可以推近到最大倍率')
  assert.ok(focusPref.panX > 800, '镜头要把左边的偏好星域带回中央，不再受旧500px拖动边界限制')
  assert.ok(Math.abs((focusW / 2 + focusPref.panX + (second.cx - 750) * focusFit * focusPref.zoom) - focusW / 2) < 1e-6)
  assert.ok(Math.abs((focusH / 2 + focusPref.panY + (second.cy - 500) * focusFit * focusPref.zoom) - focusH / 2) < 1e-6)
  for (const c of spacious.clusters) {
    const v = starFocusView(c, focusW, focusH, focusFit)
    assert.ok(v, c.name + ' 应有取景结果')
    assert.ok(v.zoom >= 1.32 - 1e-12 && v.zoom <= 2.4 + 1e-12)
    assert.ok(Math.abs(v.panX) <= 1300 + 1e-9 && Math.abs(v.panY) <= 800 + 1e-9)
    assert.ok(c.cloudR * focusFit * v.zoom <= focusTargetR + 1e-6, '聚焦后星域半径不能超过目标，不能裁掉外沿')
    if (v.zoom < 2.4 - 1e-9) assert.ok(Math.abs(c.cloudR * focusFit * v.zoom - focusTargetR) < 1e-6)
  }
  assert.equal(starFocusView(null, focusW, focusH, focusFit), null)
  assert.equal(starFocusView(biggest, 0, focusH, focusFit), null)
  assert.equal(starFocusView(biggest, focusW, focusH, 0), null)
  assert.match(src, /const STAR_PAN_X_MAX = 1300/)
  assert.match(src, /const STAR_PAN_Y_MAX = 800/)
  assert.match(src, /function starFocusView\(cluster, cssW, cssH, fit\)/)
  assert.match(src, /const focusOf = \(c\) => !focusName \? 1 : \(c\.name === focusName \? 1 : 1 - 0\.68 \* focusMix\)/)
  assert.match(src, /const eased = raw < 0\.5 \? 4 \* raw \* raw \* raw : 1 - Math\.pow\(-2 \* raw \+ 2, 3\) \/ 2/)
  assert.match(src, /duration: reducedMotion\(\) \? 0 : 840/)
  assert.match(src, /const labelAt = \(x, y\) => labelsRef\.current\.find/)
  assert.match(src, /if \(theme\) \{ focusTheme\(theme\.name\); return \}/)
  assert.match(src, /else if \(!themeLeft && focusedRef\.current\) resetView\(\)/)
  assert.match(src, /if \(focusedRef\.current\) \{ focusedRef\.current = null; setFocusedTopic\(null\) \}/)
  assert.match(src, /const starLight = focusOf\(c\)/)
  assert.match(src, /\(isMatch \? \(active \? 1\.22 : 1\) : 0\.10\) \* starCoreAlpha\(w\) \* tw \* starLight/)
  assert.match(src, /className: 'ymc-sky-focus'/)
  assert.match(src, /'正在看 · ' \+ focusedCluster\.name/)
  assert.match(src, /if \(e\.key === 'Escape' && \(focusedRef\.current \|\| cameraRef\.current\)\)/)
  assert.match(src, /\.ymc-sky-focus\{position:absolute;left:50%;top:14px;transform:translateX\(-50%\)/)
  // 2026-12-20 真机点验后补的回归：页面渲染错误要给出可见提示，窄屏页签换行且网格不能撑出横向滚动。
  assert.match(src, /class PanelBoundary extends React\.Component/)
  assert.match(src, /getDerivedStateFromError\(error\)/)
  assert.match(src, /记忆核心页面遇到了一个错误/)
  assert.match(src, /function RecallResult\(\{ r \}\)/)
  assert.match(src, /preview = h\(RecallResult, \{ r: result \}\)/)
  assert.match(src, /@media\(max-width:900px\)\{[^\n]*\.ymc-tabs\{flex-wrap:wrap;overflow-x:visible/)
  assert.match(src, /\.ymc-inbox-wrap>\*,\.ymc-ops-grid>\*,\.ymc-ledger-cols>\*,\.ymc-history-grid>\*\{min-width:0\}/)
  assert.match(src, /\.ymc-inbox-wrap\{grid-template-columns:minmax\(0,1fr\)\}/)
  // 真机点验反馈：回忆测试台从空状态变成长结果时滚动条突然出现，会把居中的整页横向挤动；容器始终预留滚动条槽位。
  assert.match(src, /\.ymc-root\{--ymc-bg:[^\n]*height:100%;overflow:auto;scrollbar-gutter:stable;background:var\(--ymc-bg\)/)
  // 安全手动操作：两个按钮都接入同源后端，busy 时由 Btn 统一禁用，结果只在成功后显示。
  assert.match(src, /busy: actionBusy === 'backup', onClick: \(\) => runAction\('backup', \{ label: backupLabel \}\)/)
  assert.match(src, /busy: actionBusy === 'rebuild', onClick: \(\) => runAction\('rebuild'\)/)
  assert.match(src, /disabled: disabled \|\| busy/)
  assert.match(src, /const actionLock = useRef\(false\)/)
  assert.match(src, /if \(actionLock\.current\) return/)
  assert.match(src, /async function runAction\(name, body\)/)
  assert.match(src, /finally \{ actionLock\.current = false; setActionBusy\(''\) \}/)
  // v0.17.0 冷暖心绪：雾色只取每团真实锚点/知识占比，纯暖、纯冷、混居与空输入都可预测。
  const mistProfile = mod.__test && mod.__test.starMistProfile
  const mistLayers = mod.__test && mod.__test.starMistLayers
  assert.equal(typeof mistProfile, 'function')
  assert.equal(typeof mistLayers, 'function')
  assert.deepEqual(mistProfile(null), { warmShare: 0, coolShare: 0, warmCount: 0, coolCount: 0, temperature: 'empty' })
  assert.deepEqual(mistProfile({ warmCount: 0, coolCount: 0 }), { warmShare: 0, coolShare: 0, warmCount: 0, coolCount: 0, temperature: 'empty' })
  assert.deepEqual(mistProfile({ warmCount: 54, coolCount: 0 }), { warmShare: 1, coolShare: 0, warmCount: 54, coolCount: 0, temperature: 'warm' })
  assert.deepEqual(mistProfile({ warmCount: 0, coolCount: 3 }), { warmShare: 0, coolShare: 1, warmCount: 0, coolCount: 3, temperature: 'cool' })
  assert.deepEqual(mistProfile({ warmCount: 3, coolCount: 1 }), { warmShare: 0.75, coolShare: 0.25, warmCount: 3, coolCount: 1, temperature: 'warm' })
  assert.deepEqual(mistProfile({ warmCount: 1, coolCount: 1 }), { warmShare: 0.5, coolShare: 0.5, warmCount: 1, coolCount: 1, temperature: 'balanced' })
  // 旧形状/外部数据没有预统计时，从 cards.kind 现算，不按团名猜冷暖。
  assert.deepEqual(mistProfile({ name: '知识', items: [{ kind: 'anchor' }, { kind: 'anchor' }] }), { warmShare: 1, coolShare: 0, warmCount: 2, coolCount: 0, temperature: 'warm' })
  assert.deepEqual(mistProfile({ items: [{ kind: 'anchor' }, { kind: 'knowledge' }, { kind: 'knowledge' }] }), { warmShare: 1 / 3, coolShare: 2 / 3, warmCount: 1, coolCount: 2, temperature: 'cool' })
  assert.equal(mistProfile({ cool: true, count: 4 }).temperature, 'cool')
  const warmLayers = mistLayers({ name: '偏好', seed: 12345, warmCount: 54, coolCount: 0 })
  assert.equal(warmLayers.length, 2, '纯暖星域只垫主雾与一缕薄雾，不混冷色')
  assert.deepEqual(warmLayers.map((l) => [l.temperature, l.share, l.alpha]), [['warm', 1, 0.108], ['warm', 1, 0.047]])
  for (const l of warmLayers) {
    for (const key of ['dx', 'dy', 'rx', 'ry', 'rot']) assert.ok(Number.isFinite(l[key]))
    assert.ok(l.rx > l.ry && l.ry > 0, '柔雾应是贴着群心的横向宽椭圆，不是另一颗星')
  }
  const coolLayers = mistLayers({ name: '系统/规则', seed: 67890, warmCount: 0, coolCount: 3 })
  assert.equal(coolLayers.length, 2)
  assert.equal(coolLayers.every((l) => l.temperature === 'cool' && l.share === 1), true)
  const mixedLayers = mistLayers({ name: '混居', seed: 24680, warmCount: 3, coolCount: 1 })
  assert.deepEqual(mixedLayers.map((l) => [l.temperature, l.share, l.alpha]), [['warm', 0.75, 0.108], ['warm', 0.75, 0.047], ['cool', 0.25, 0.108], ['cool', 0.25, 0.047]])
  assert.deepEqual(mistLayers({ seed: 1, warmCount: 0, coolCount: 0 }), [])
  assert.deepEqual(mistLayers({ name: '稳定', seed: 7, warmCount: 2, coolCount: 1 }), mistLayers({ name: '稳定', seed: 7, warmCount: 2, coolCount: 1 }), '同一星域每帧雾形应稳定，不能闪烁换位')
  assert.match(src, /main: 0\.108, wisp: 0\.047/)
  assert.match(src, /function starMistProfile\(cluster\)/)
  assert.match(src, /function starMistLayers\(cluster\)/)
  assert.match(src, /function drawStarMist\(ctx, cluster, x, y, radius, light, time, calm\)/)
  assert.match(src, /if \(!layers\.length\) return[\s\S]{0,800}createRadialGradient/)
  assert.match(src, /drawStarMist\(ctx, c, x, y, Math\.max\(12, c\.cloudR \* scale\), cloudLight, calm \? 0 : ms, calm\)/)
  assert.match(src, /const cloudLight = focusOf\(c\) \* \(1 \+ 0\.11 \* focusMix\)/)
})

await okAsync('10.13a 时间线星河：只按真实入馆日期铺开，日团冷暖与浓淡由真实卡片决定，氛围尘不冒充记录', async () => {
  let captured = null
  const oldWindow = globalThis.window
  try {
    globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
    const url = pathToFileURL(path.resolve(import.meta.dirname, '../client.js')).href + '?timeline=' + Date.now()
    await import(url)
  } finally {
    if (oldWindow === undefined) delete globalThis.window
    else globalThis.window = oldWindow
  }
  const stub = new Proxy({ createElement: () => null, Component: class { constructor(props) { this.props = props } } }, { get(t, k) { return k in t ? t[k] : () => {} } })
  const mod = captured.factory((name) => { if (name === 'react') return stub; throw new Error('unexpected require ' + name) })
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../client.js'), 'utf8')
  const buildTimeline = mod.__test && mod.__test.buildTimeline
  const timelineGeometry = mod.__test && mod.__test.timelineGeometry
  const timelineMood = mod.__test && mod.__test.timelineMood
  assert.equal(typeof buildTimeline, 'function')
  assert.equal(typeof timelineGeometry, 'function')
  assert.equal(typeof timelineMood, 'function')
  const at = (day, hour = 12) => new Date(2026, 11, day, hour).toISOString()
  const cards = [
    { id: 'tl-a1', title: '暖一', kind: 'anchor', weight: 5, used: 2, createdAt: at(1) },
    { id: 'tl-a2', title: '暖二', kind: 'anchor', weight: 3, used: 0, createdAt: at(1) },
    { id: 'tl-k1', title: '冷一', kind: 'knowledge', weight: 4, used: 0, createdAt: at(1) },
    { id: 'tl-a3', title: '暖三', kind: 'anchor', weight: 4, used: 0, createdAt: at(3) },
    { id: 'tl-bad', title: '坏时间', kind: 'anchor', weight: 1, createdAt: 'not-a-date' },
  ]
  const timeline = buildTimeline(cards)
  assert.equal(timeline.days.length, 3, '12/1 到 12/3 之间的空白日也要保留，不能跳号')
  assert.deepEqual(timeline.days.map((d) => d.items.length), [3, 0, 1])
  assert.equal(timeline.skipped, 1)
  assert.equal(timeline.days.flatMap((d) => d.items).every((c) => c.id.startsWith('tl-')), true)
  const mixed = timelineMood(timeline.days[0])
  assert.equal(mixed.total, 3)
  assert.equal(mixed.warmCount, 2)
  assert.equal(mixed.coolCount, 1)
  assert.equal(mixed.used, 1)
  assert.ok(Math.abs(mixed.warmShare - 2 / 3) < 1e-12)
  assert.ok(Math.abs(mixed.coolShare - 1 / 3) < 1e-12)
  assert.equal(mixed.temperature, 'warm')
  assert.deepEqual(mixed.rgb, [223, 215, 184], '混居日颜色按真实张数混合，不是整团硬涂成金色')
  assert.ok(mixed.strength > 0.28 && mixed.strength <= 1)
  const empty = timelineMood(timeline.days[1])
  assert.equal(empty.total, 0)
  assert.equal(empty.strength, 0)
  assert.deepEqual(empty.rgb, [255, 216, 148])
  const pureWarm = timelineMood(timeline.days[2])
  assert.deepEqual(pureWarm.rgb, [255, 216, 148])
  assert.equal(pureWarm.temperature, 'warm')
  // 全锚点偏暖、知识占多数偏冷、混合时两层比例相加为1；无效输入不抛错。
  assert.equal(timelineMood({ key: 'k', items: [{ kind: 'knowledge', weight: 3 }, { kind: 'knowledge', weight: 4 }, { kind: 'anchor', weight: 3 }] }).temperature, 'cool')
  const balanced = timelineMood({ key: 'm', items: [{ kind: 'knowledge', weight: 3 }, { kind: 'anchor', weight: 3 }] })
  assert.equal(balanced.temperature, 'balanced')
  assert.ok(Math.abs(balanced.warmShare - 0.5) < 1e-12 && Math.abs(balanced.coolShare - 0.5) < 1e-12)
  assert.equal(timelineMood(null).total, 0)
  const geom = timelineGeometry(timeline.days, 1000)
  assert.equal(geom.centers.length, 3)
  assert.equal(geom.centers[1].r, 0, '空白日只留刻度，不画假星')
  assert.equal(geom.centers[1].stars.length, 0)
  assert.ok(geom.centers[0].r > 0 && geom.centers[2].r > 0)
  assert.ok(geom.centers[0].x < geom.centers[1].x && geom.centers[1].x < geom.centers[2].x)
  assert.equal(geom.totalW >= 1000, true)
  for (const center of geom.centers) {
    for (const star of center.stars) {
      const dx = star.x - center.x
      const dy = star.y - center.cy
      assert.equal(Number.isFinite(star.x) && Number.isFinite(star.y), true)
      assert.ok(Math.hypot(dx, dy) <= center.r + 1e-9, '每颗星都留在当天星团边缘内，不越过邻日刻度')
      assert.ok(dx * dx + dy * dy > 0, '星与所属日团中心不能重合')
    }
  }
  assert.match(src, /const ratio = Math\.pow\(unit, 0\.58\) \* \(0\.88 \+/)
  assert.equal(src.includes('const angle = j * STAR_GOLDEN + phase'), false, '时间线不能退回逐行旋转的规则同心螺旋')
  assert.match(src, /const TIMELINE_MOTES = \(\(\) => \{/)
  assert.match(src, /function timelineMood\(day\)/)
  assert.match(src, /function timelineDayAura\(ctx, center, mood, activeOn, time, calm\)/)
  assert.match(src, /function drawTimelineAtmosphere\(ctx, W, H, baseY, time, calm\)/)
  assert.match(src, /timelineDayAura\(ctx, c, moods\.get\(d\.key\), d\.key === activeKeyRef\.current, calm \? 0 : ms, calm\)/)
  assert.match(src, /河床的细尘只是极淡的氛围底纹，不参与命中、点击或计数；会发光的日团全部来自真实卡片/)
  assert.match(src, /const phase = calm \? \(i \+ 0\.5\) \/ 11 :/)
  assert.match(src, /activeMood && activeMood\.coolCount > 0 \? ' · 暖金 ' \+ activeMood\.warmCount \+ ' \/ 冷蓝 ' \+ activeMood\.coolCount/)
})

ok('10.14 冷却不改写门槛分母：高分卡冷却后，其余卡的 tier 与 bestRelevance 仍用冷却前全体最高分', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'hot-high', title: '樱桃测试台 樱桃', weight: 4, tone: '笑', topic: '测试', createdAt: '2026-12-20T09:00:00+08:00', clues: ['樱桃', '测试台', '冷却'], body: '高分卡。' })
    addAnchor(root, { id: 'hot-low', title: '樱桃测试台小记', weight: 3, tone: '笑', topic: '测试', createdAt: '2026-12-20T09:00:00+08:00', clues: ['樱桃', '测试台'], body: '另一张卡。' })
    const now = new Date('2026-12-20T10:30:00+08:00')
    writeNewFile(root, 'usage/usage.json', JSON.stringify({ version: 1, cards: { 'hot-high': { shown: 1, used: 0, lastShownAt: '2026-12-20T10:25:00+08:00' } } }))
    const cfg = { ...DEFAULT_CONFIG, root, recallTopK: 4, recallExemptQuota: 4, recallTopicQuota: 4, recallMinRelevance: 0.01 }
    const warm = rankCards(root, { text: '樱桃测试台', cfg, now, requireClues: true, cooldownMinutes: 0, quotas: true, diagnostics: true })
    const cooled = rankCards(root, { text: '樱桃测试台', cfg, now, requireClues: true, cooldownMinutes: 30, quotas: true, diagnostics: true })
    assert.ok(warm.diagnostics.bestRelevance > 0)
    assert.equal(cooled.diagnostics.bestRelevance, warm.diagnostics.bestRelevance)
    assert.deepEqual(cooled.diagnostics.cooledDown.map((x) => x.card.id), ['hot-high'])
    assert.equal(cooled.top.some((x) => x.card.id === 'hot-high'), false)
    const low = cooled.top.find((x) => x.card.id === 'hot-low')
    assert.ok(low)
    assert.equal(low.tier, Math.round((low.relevance / warm.diagnostics.bestRelevance) * 10))
  })
})

ok('10.15 日维护失败留痕并在恢复后自动重试清错，不把旧错误粘成永久故障', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'health-card', title: '维护健康测试', weight: 3, topic: '测试', createdAt: '2026-12-20T09:00:00+08:00', exempt: 'none', body: '正文。' })
    const weights = path.join(root, 'usage', 'weights.json')
    fs.rmSync(weights, { force: true })
    fs.mkdirSync(weights)
    const cfg = { ...DEFAULT_CONFIG, root, autoOrganize: true, eveningHour: 22 }
    const now = new Date('2026-12-20T10:30:00+08:00')
    const first = runAutoMaintenance(root, cfg, { now })
    const failed = loadAutoState(root)
    assert.equal(first.skipped, false)
    assert.ok(failed.lastError && failed.lastError.message, '失败应留下可读错误')
    assert.notEqual(failed.lastMaintenanceDay, '2026-12-20')
    fs.rmdirSync(weights)
    const second = runAutoMaintenance(root, cfg, { now })
    const recovered = loadAutoState(root)
    assert.deepEqual(second.actions.map((a) => a.type), ['daily-maintenance'])
    assert.equal(recovered.lastError, null)
    assert.equal(recovered.lastMaintenanceDay, '2026-12-20')
    assert.equal(fs.existsSync(weights), true)
  })
})

ok('10.16 维护按钮后端：只在临时库执行备份与重建，返回真实结果；失败会抛出而非假成功', () => {
  withRoot((root) => {
    addAnchor(root, { id: 'maint-card', title: '维护按钮测试', weight: 3, topic: '测试', createdAt: NOW, clues: ['维护'], body: '只用于临时库的维护测试。' })
    const h = harness(root, NOW)
    const backup = h.service.backup({ label: '按钮验收/非法字符' })
    assert.ok(backup.files > 0 && backup.bytes > 0)
    assert.equal(backup.meta.label, '按钮验收非法字符')
    assert.match(backup.dir, /按钮验收非法字符$/)
    assert.match(backup.message, /^备份完成：/)
    assert.equal(backup.meta.label.includes('/'), false)
    assert.equal(fs.existsSync(root), true)
    const rebuilt = h.service.rebuildIndex()
    assert.equal(rebuilt.cardCount, 1)
    assert.match(rebuilt.message, /^索引已重建：1 张卡/)
    // 让派生索引的目标路径变成目录，制造真实的写入失败；必须抛出，不能返回成功文案。
    const clusters = path.join(root, 'index', 'clusters.json')
    fs.rmSync(clusters, { force: true })
    fs.mkdirSync(clusters)
    assert.throws(() => h.service.rebuildIndex())
  })
})

ok('10.17 图书馆目录：后端分页/搜索/类型/主题/用过筛选；列表无全文，详情按需读取，反复翻页不改文件', () => {
  withRoot((root) => {
    const base = Date.parse('2026-12-01T09:00:00+08:00')
    for (let i = 0; i < 62; i++) {
      addAnchor(root, {
        id: `anchor-${String(i).padStart(2, '0')}`,
        title: `樱桃年轮 ${String(i).padStart(2, '0')}`,
        weight: (i % 5) + 1,
        tone: i % 2 ? '笑' : '认真',
        topic: ['相处', '工作', '绘画'][i % 3],
        createdAt: new Date(base + i * 60000).toISOString(),
        exempt: 'none',
        clues: ['樱桃', '年轮', `编号${i}`],
        body: `第${i}张目录记录。列表只给摘要，正文只在点开卡片时读取；这里故意写长一点，方便验证不会混进分页响应。${'目录正文'.repeat(12)}`,
      })
    }
    for (let i = 0; i < 5; i++) {
      addAnchor(root, {
        kind: 'knowledge', id: `knowledge-${i}`, title: `色彩知识 ${i}`, weight: 3,
        tone: '认真', section: i % 2 ? '设计' : '绘画',
        createdAt: new Date(base + (70 + i) * 60000).toISOString(), exempt: 'none',
        clues: ['颜色', '分配'], body: `知识全文 ${i}：颜色有限时，分配比挑选更重要。`,
      })
    }
    const seenAt = '2026-12-20T10:25:00+08:00'
    writeNewFile(root, 'usage/usage.json', JSON.stringify({
      version: 1,
      cards: {
        'anchor-00': { shown: 4, used: 2, lastShownAt: seenAt, lastUsedAt: '2026-12-20T10:26:00+08:00' },
        'anchor-05': { shown: 2, used: 1, lastShownAt: seenAt, lastUsedAt: '2026-12-20T10:27:00+08:00' },
        'knowledge-0': { shown: 1, used: 0, lastShownAt: seenAt },
      },
    }))
    const cfg = effectiveConfig({ root }, root)
    const before = snapshot(root)
    const first = readLibrary(root, cfg, { page: '1', pageSize: '10', sort: 'recent', now: nowDate })
    assert.equal(first.total, 67)
    assert.equal(first.allTotal, 67)
    assert.equal(first.page, 1)
    assert.equal(first.pageSize, 10)
    assert.equal(first.pageCount, 7)
    assert.equal(first.hasPrev, false)
    assert.equal(first.hasNext, true)
    assert.equal(first.cards.length, 10)
    assert.deepEqual(first.counts, { total: 67, anchors: 62, knowledge: 5, used: 2, topics: 4 })
    assert.equal(first.topics.length, 4)
    assert.equal(first.topics.reduce((n, t) => n + t.count, 0), 67)
    for (const row of first.cards) {
      assert.equal(Object.prototype.hasOwnProperty.call(row, 'body'), false)
      assert.equal(typeof row.excerpt, 'string')
      assert.ok(row.excerpt.length <= 151)
    }
    for (let i = 1; i < first.cards.length; i++) assert.ok(first.cards[i - 1].createdAt >= first.cards[i].createdAt)
    // 翻完所有页：不重不漏，正好 67 张；每页只回自己那 10 张（末页 7 张）。
    const ids = []
    for (let page = 1; page <= first.pageCount; page++) {
      const part = readLibrary(root, cfg, { page, pageSize: 10, sort: 'recent', now: nowDate })
      assert.equal(part.cards.length, page < 7 ? 10 : 7)
      ids.push(...part.cards.map((c) => c.id))
    }
    assert.equal(ids.length, 67)
    assert.equal(new Set(ids).size, 67)
    // 筛选与搜索都在后端完成，total 是筛选后的总数，馆藏计数仍是全馆。
    const knowledge = readLibrary(root, cfg, { kind: 'knowledge', now: nowDate })
    assert.equal(knowledge.total, 5)
    assert.equal(knowledge.allTotal, 67)
    assert.equal(knowledge.cards.every((c) => c.kind === 'knowledge'), true)
    assert.equal(knowledge.cards.find((c) => c.id === 'knowledge-0').topic, '绘画')
    const used = readLibrary(root, cfg, { onlyUsed: '1', now: nowDate })
    assert.equal(used.total, 2)
    assert.equal(used.cards.every((c) => c.used > 0), true)
    assert.deepEqual(used.cards.map((c) => c.id).sort(), ['anchor-00', 'anchor-05'])
    const both = readLibrary(root, cfg, { kind: 'anchor', topic: '相处', onlyUsed: true, now: nowDate })
    assert.equal(both.total, 1)
    assert.equal(both.cards[0].id, 'anchor-00')
    const found = readLibrary(root, cfg, { q: '年轮 42', now: nowDate })
    assert.equal(found.total, 1)
    assert.equal(found.cards[0].id, 'anchor-42')
    const none = readLibrary(root, cfg, { q: '绝对不存在的查询词', now: nowDate })
    assert.equal(none.total, 0)
    assert.equal(none.cards.length, 0)
    assert.equal(none.page, 1)
    assert.equal(none.pageCount, 1)
    // 边界：越界页夹到末页；页大小非法回默认、过大封顶 48。
    const last = readLibrary(root, cfg, { page: '999', pageSize: 10, now: nowDate })
    assert.equal(last.page, 7)
    assert.equal(last.cards.length, 7)
    const big = readLibrary(root, cfg, { pageSize: '9999', now: nowDate })
    assert.equal(big.pageSize, 48)
    assert.equal(big.cards.length, 48)
    assert.equal(big.pageCount, 2)
    const bad = readLibrary(root, cfg, { page: 'abc', pageSize: 'abc', now: nowDate })
    assert.equal(bad.page, 1)
    assert.equal(bad.pageSize, 24)
    // 概览只带少量入口卡摘要，不把全部卡塞给首页。
    const overview = readLibraryOverview(root, cfg, { now: nowDate })
    assert.equal(overview.counts.total, 67)
    assert.equal(overview.topics.length, 4)
    assert.equal(overview.recent.length, 6)
    assert.equal(overview.recentlyUsed.length, 2)
    // “最近用过”按 lastUsedAt 倒序，不按累计次数；anchor-05 最近一次使用更晚。
    assert.equal(overview.recentlyUsed[0].id, 'anchor-05')
    assert.equal(overview.recentlyUsed[0].used, 1)
    assert.equal(overview.recentlyUsed[1].id, 'anchor-00')
    assert.equal(overview.recentlyUsed[1].used, 2)
    for (const row of [...overview.recent, ...overview.recentlyUsed]) {
      assert.equal(Object.prototype.hasOwnProperty.call(row, 'body'), false)
      assert.equal(typeof row.excerpt, 'string')
    }
    // 点开某一页某张卡时才读全文；知识条目的分区回退为可读主题。
    const detailAnchor = readLibraryCard(root, cfg, 'anchor-42', { now: nowDate })
    assert.equal(detailAnchor.card.id, 'anchor-42')
    assert.equal(detailAnchor.card.body, `第42张目录记录。列表只给摘要，正文只在点开卡片时读取；这里故意写长一点，方便验证不会混进分页响应。${'目录正文'.repeat(12)}`)
    assert.equal(detailAnchor.card.used, 0)
    const detailKnowledge = readLibraryCard(root, cfg, 'knowledge-0', { now: nowDate })
    assert.equal(detailKnowledge.card.kind, 'knowledge')
    assert.equal(detailKnowledge.card.topic, '绘画')
    assert.match(detailKnowledge.card.body, /^知识全文 0/)
    assert.throws(() => readLibraryCard(root, cfg, 'no-such-card', { now: nowDate }), /没有找到这张卡/)
    assert.deepEqual(snapshot(root), before, '翻页、筛选、搜索、概览、详情都不得写盘')
  })
})

ok('10.18 规模预演：模拟 2400 张卡，默认页只返回 24 张摘要、全馆计数真实、响应有界且读取流畅', () => {
  withRoot((root) => {
    const cfg = effectiveConfig({ root }, root)
    const total = 2400
    const base = Date.parse('2026-11-01T09:00:00+08:00')
    const longBody = '这是用于规模预演的长正文，不应出现在列表响应里。'.repeat(12)
    for (let i = 0; i < total; i++) {
      const id = `bulk-${String(i).padStart(4, '0')}`
      const isKnowledge = i % 8 === 0
      const kindLine = isKnowledge ? 'section: 规模知识' : `topic: 分卷${String(i % 31).padStart(2, '0')}`
      const md = [
        '---', `id: ${id}`, `title: ${JSON.stringify('批量卡片 ' + i)}`, `weight: ${(i % 5) + 1}`,
        kindLine, `createdAt: ${new Date(base + i * 60000).toISOString()}`, 'status: active', 'exempt: none',
        'clues: ["批量", "规模预演"]', '---', '', `第${i}张。${longBody}`, '',
      ].join('\n')
      writeNewFile(root, `${isKnowledge ? 'knowledge/entries' : 'anchors'}/${id}.md`, md)
    }
    const samplePath = path.join(root, 'anchors', 'bulk-0001.md')
    const mtimeBefore = fs.statSync(samplePath).mtimeMs
    const started = performance.now()
    const page = readLibrary(root, cfg, { page: 3, pageSize: 24, sort: 'topic', now: nowDate })
    const elapsed = performance.now() - started
    assert.equal(page.total, 2400)
    assert.equal(page.allTotal, 2400)
    assert.deepEqual(page.counts, { total: 2400, anchors: 2100, knowledge: 300, used: 0, topics: 32 })
    assert.equal(page.cards.length, 24)
    assert.equal(page.page, 3)
    assert.equal(page.pageCount, 100)
    assert.equal(page.hasPrev, true)
    assert.equal(page.hasNext, true)
    assert.equal(page.cards.every((c) => !Object.prototype.hasOwnProperty.call(c, 'body') && typeof c.excerpt === 'string'), true)
    const payloadBytes = Buffer.byteLength(JSON.stringify(page))
    assert.ok(payloadBytes < 64 * 1024, `分页响应应保持小体积，实际 ${payloadBytes} 字节`)
    assert.ok(elapsed < 8000, `2400 张卡的分页读取耗时异常：${elapsed.toFixed(0)}ms`)
    const firstOverview = readLibraryOverview(root, cfg, { now: nowDate })
    assert.equal(firstOverview.counts.total, 2400)
    assert.equal(firstOverview.recent.length, 6)
    assert.equal(firstOverview.topics.length, 32)
    const filtered = readLibrary(root, cfg, { kind: 'knowledge', q: '批量卡片', pageSize: 24, now: nowDate })
    assert.equal(filtered.total, 300)
    assert.equal(filtered.cards.length, 24)
    assert.equal(filtered.cards.every((c) => c.kind === 'knowledge'), true)
    const one = readLibrary(root, cfg, { q: '第2399张', now: nowDate })
    assert.equal(one.total, 1)
    assert.equal(one.cards[0].id, 'bulk-2399')
    const detail = readLibraryCard(root, cfg, 'bulk-0001', { now: nowDate })
    assert.equal(detail.card.body, `第1张。${longBody}`)
    assert.equal(fs.statSync(samplePath).mtimeMs, mtimeBefore, '目录读取不能改动卡片文件')
    console.log(`  info: 2400 cards -> page ${payloadBytes} bytes, one directory read ${elapsed.toFixed(0)}ms`)
  })
})

await okAsync('10.19 随包 AI 使用规约：只读内置文档，随安装分发给别的 AI，不夹带私有路径或真实记忆', async () => {
  const guide = readAiGuide()
  assert.ok(guide.length > 5000)
  for (const heading of ['给 AI 的记忆核心使用规约', '## 1. 记忆的层级与分寸', '## 4. 复核、转正与清理', '## 6. 对用户隐私与记忆质量的承诺']) assert.ok(guide.includes(heading))
  for (const tool of ['memory_recall', 'memory_mark_used', 'memory_candidate', 'memory_pending_close', 'memory_promote', 'memory_guide', 'memory_journal']) assert.ok(guide.includes(tool), '规约应提到 ' + tool)
  for (const secret of [process.env.USERNAME || '', path.join(os.homedir(), 'private-memory'), 'D:\\private-workspace', 'cand-202612', 'pend-202612']) {
    if (secret.length >= 6) assert.equal(guide.includes(secret), false, '随包规约不能夹带私有内容：' + secret)
  }
  assert.match(guide, /不会自动转正|不自动决定长期去留/)
  assert.match(guide, /密码、密钥、证件/)
  assert.ok(guide.includes('小账本的日常习惯'))
  assert.match(guide, /不是流水账，也不是只记惊天动地的大事/)
  assert.match(guide, /纯粹查资料或随口瞎扯，一般不单独记/)
  assert.match(guide, /它只进当天小账本，默认不进长期图书馆/)
})

console.log(`\nstep10 tests: ${passed} passed`)

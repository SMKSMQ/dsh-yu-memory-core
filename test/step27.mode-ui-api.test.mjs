// Step 27 MODE-3 阶段3：前端所需的模式状态、三视图与共享卡双语编辑后端接口（只操作临时库）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensureRoot, writeNewFile } from '../lib/boundary.js'
import { DEFAULT_CONFIG } from '../lib/contract.js'
import { assignModeClassifications } from '../lib/mode-ledger.js'
import { loadCards } from '../lib/retrieve.js'
import { createMemoryService } from '../lib/webapi.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}
function superRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mode3-${tag}-`))
  ensureRoot(root)
  return root
}
function addCard(root, kind, id, title, body, { clues = [], topic = '用户', extra = '' } = {}) {
  const rel = kind === 'knowledge' ? `knowledge/entries/${id}.md` : `anchors/${id}.md`
  writeNewFile(root, rel, ['---', `id: ${id}`, `title: ${title}`, 'weight: 3', `topic: ${topic}`, `clues: ${JSON.stringify(clues)}`, 'status: active', 'exempt: none', ...(extra ? [extra] : []), '---', '', body, ''].join('\n'))
}
function seed(root) {
  addCard(root, 'anchor', 'card-c', '陪伴海边蛋糕', '原文陪伴卡：今晚在海边分一块小蛋糕，风很轻。', { clues: ['海边', '晚风', '蛋糕'], topic: '重要时刻' })
  addCard(root, 'anchor', 'card-w', '工作部署回归', '原文工作卡：上线部署前先跑回归测试，检查清单再发布。', { clues: ['部署', '发布', '回归'], topic: '工作' })
  addCard(root, 'knowledge', 'know-w', '知识发布检查', '原文知识卡：发布前核对版本号并备份数据库。', { clues: ['发布', '备份'], topic: '知识', extra: 'section: 代码工程' })
  addCard(root, 'anchor', 'card-s', '共享身份卡', '原文共享卡：我是曦宝，陪阿晟把日子过好，工作也认真。', { clues: ['曦宝', '海边', '晚风'], topic: '人格' })
  addCard(root, 'anchor', 'card-u', '未分类卡', '未分类原文：海边部署都要小心。', { clues: ['海边', '部署'], topic: '未分主题' })
  assignModeClassifications(root, [
    { id: 'card-c', bucket: 'companion' }, { id: 'card-w', bucket: 'work' },
    { id: 'know-w', bucket: 'work' }, { id: 'card-s', bucket: 'shared' },
  ], { batchId: 'mode3-batch', now: new Date('2027-01-01T11:20:00+08:00'), confirmedBy: '测试', requireAllCards: false })
}
function snapshotCards(root) {
  const map = new Map()
  for (const sub of ['anchors', 'knowledge/entries']) {
    const abs = path.join(root, sub)
    if (!fs.existsSync(abs)) continue
    for (const name of fs.readdirSync(abs)) map.set(`${sub}/${name}`, fs.readFileSync(path.join(abs, name)))
  }
  return map
}
function sameBytes(a, b) {
  assert.equal(a.size, b.size)
  for (const [k, v] of a) assert.equal(Buffer.compare(v, b.get(k)), 0, `卡片原文被改：${k}`)
}

try {
  await ok('27.1 模式下三视图：陪伴=陪伴+共享、工作=工作+共享（不再混入陪伴/未分类）、共享视图只列共享卡且带双语文风状态', () => {
    const root = superRoot('views')
    seed(root)
    const baseCfg = { ...DEFAULT_CONFIG, root, recallEngine: 'keyword' }
    const svc = createMemoryService({ baseCfg, getCfg: () => baseCfg, setCfg: () => {}, clock: () => new Date('2027-01-01T12:00:00+08:00') })
    const st0 = svc.modeState({ sessionId: 's-new' })
    assert.equal(st0.mode, 'companion')
    assert.equal(st0.bound, false)
    assert.equal(st0.counts.companion, 1)
    assert.equal(st0.counts.work, 2)
    assert.equal(st0.counts.shared, 1)
    assert.equal(st0.counts.unclassified, 1)
    assert.deepEqual(st0.views, { companion: 2, work: 3, shared: 1 })

    const comp = svc.library({ view: 'companion' })
    assert.equal(comp.total, 2)
    assert.deepEqual(comp.cards.map((c) => c.id).sort(), ['card-c', 'card-s'])
    assert.deepEqual(comp.cards.map((c) => c.modeBucket).sort(), ['companion', 'shared'])
    const work = svc.library({ view: 'work' })
    assert.equal(work.total, 3)
    assert.deepEqual(work.cards.map((c) => c.id).sort(), ['card-s', 'card-w', 'know-w'])
    assert.ok(!work.cards.some((c) => c.id === 'card-c' || c.id === 'card-u'), '工作视图只列工作+共享')
    assert.equal(comp.total, 2, '陪伴视图只列陪伴+共享')
    assert.ok(!comp.cards.some((c) => c.id === 'card-w' || c.id === 'know-w' || c.id === 'card-u'))

    const shared = svc.library({ view: 'shared' })
    assert.equal(shared.total, 1)
    assert.equal(shared.cards[0].id, 'card-s')
    assert.equal(shared.cards[0].modeBucket, 'shared')
    assert.equal(shared.cards[0].styles.companion.status, 'original')
    assert.equal(shared.cards[0].styles.work.status, 'original')
    const noView = svc.library({})
    assert.equal(noView.total, 5, '无 view（旧调用）保持全量')
    assert.equal(noView.view, undefined)
  })

  await ok('27.2 手动绑定：界面绑定写旁挂账本，记忆核对 GET 状态不写盘，未知会话默认陪伴', () => {
    const root = superRoot('bind')
    seed(root)
    const baseCfg = { ...DEFAULT_CONFIG, root, recallEngine: 'keyword' }
    const svc = createMemoryService({ baseCfg, getCfg: () => baseCfg, setCfg: () => {}, clock: () => new Date('2027-01-01T12:05:00+08:00') })
    const modesPath = path.join(root, 'modes', 'session-modes.jsonl')
    assert.equal(fs.existsSync(modesPath), false)
    svc.modeState({ sessionId: 's-ui' })
    assert.equal(fs.existsSync(modesPath), false, '读状态不得写会话模式账')
    const bound = svc.bindSessionMode({ sessionId: 's-ui', mode: 'work', note: '用户点工作模式' })
    assert.equal(bound.mode, 'work')
    assert.equal(bound.bound, true)
    assert.match(bound.message, /工作模式/)
    const st = svc.modeState({ sessionId: 's-ui' })
    assert.equal(st.mode, 'work')
    assert.equal(st.bound, true)
    const again = svc.bindSessionMode({ sessionId: 's-ui', mode: 'work' })
    assert.equal(again.message, '当前已是工作模式')
    assert.throws(() => svc.bindSessionMode({ sessionId: 's-ui', mode: 'shared' }), /companion 或 work/)
    assert.throws(() => svc.bindSessionMode({ mode: 'work' }), /缺少 sessionId/)
  })

  await ok('27.3 共享卡双语编辑：草稿不生效、批准后各侧取各自文风、共享视图保留原文、原文文件字节不变、撤回回退', () => {
    const root = superRoot('styles')
    seed(root)
    const before = snapshotCards(root)
    const baseCfg = { ...DEFAULT_CONFIG, root, recallEngine: 'keyword' }
    const svc = createMemoryService({ baseCfg, getCfg: () => baseCfg, setCfg: () => {}, clock: () => new Date('2027-01-01T12:10:00+08:00') })
    const raw = '原文共享卡：我是曦宝，陪阿晟把日子过好，工作也认真。'
    const draftW = '工作口吻：同一张共享卡，用于严谨核对与工作汇报。'
    const draftC = '陪伴口吻：我是曦宝，陪阿晟把日子过好，工作也认真，回家就好好说话。'
    const stagedW = svc.stageStyle({ cardId: 'card-s', mode: 'work', title: '共享身份卡（工作口吻）', body: draftW, reason: '工作侧更清晰' })
    assert.equal(stagedW.row.status, 'draft')
    assert.equal(stagedW.row.styleVersion, 1)
    assert.match(stagedW.message, /尚未生效/)
    const rawDetail = svc.libraryCard({ id: 'card-s', view: 'shared' }).card
    assert.equal(rawDetail.body, raw)
    assert.equal(rawDetail.variants.work.latest.status, 'draft')
    assert.equal(rawDetail.variants.work.applied, false)
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'work' }).card.body, raw, '草稿不能进工作视图')
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'companion' }).card.body, raw)

    const appliedW = svc.setStyle({ cardId: 'card-s', mode: 'work', status: 'applied', expectStyleVersion: 1, reason: '人工批准' })
    assert.equal(appliedW.row.status, 'applied')
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'work' }).card.body, draftW)
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'companion' }).card.body, raw, '工作口吻不得串到陪伴侧')
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'shared' }).card.body, raw, '共享视图的原文仍可核对')
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'shared' }).card.variants.work.effective.body, draftW)

    const stagedC = svc.stageStyle({ cardId: 'card-s', mode: 'companion', title: '共享身份卡（陪伴口吻）', body: draftC })
    assert.equal(stagedC.row.styleVersion, 1)
    svc.setStyle({ cardId: 'card-s', mode: 'companion', status: 'applied', expectStyleVersion: 1 })
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'companion' }).card.body, draftC)
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'work' }).card.body, draftW)
    const sharedDetail = svc.libraryCard({ id: 'card-s', view: 'shared' }).card
    assert.equal(sharedDetail.body, raw)
    assert.equal(sharedDetail.variants.companion.effective.body, draftC)
    assert.equal(sharedDetail.variants.work.effective.body, draftW)
    assert.equal(loadCards(root).cards.find((c) => c.id === 'card-s').body, raw)

    const staleExpect = (() => { try { svc.setStyle({ cardId: 'card-s', mode: 'companion', status: 'revoked', expectStyleVersion: 99 }); return null } catch (e) { return e.message } })()
    assert.match(staleExpect || '', /文风版本已变化/)
    const revoked = svc.setStyle({ cardId: 'card-s', mode: 'work', status: 'revoked', expectStyleVersion: 1 })
    assert.equal(revoked.row.status, 'revoked')
    const fallback = svc.libraryCard({ id: 'card-s', view: 'work' }).card
    assert.equal(fallback.body, raw)
    assert.equal(fallback.styleStatus, 'revoked')
    assert.equal(fallback.styleFallback, true)
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'companion' }).card.body, draftC, '撤回工作口吻不影响陪伴口吻')
    sameBytes(before, snapshotCards(root))
  })

  await ok('27.4 回忆测试台按会话模式预演：绑定工作才出现工作卡，陪伴不泄露；共享卡取当前模式文风', async () => {
    const root = superRoot('preview')
    seed(root)
    const baseCfg = { ...DEFAULT_CONFIG, root, recallEngine: 'keyword', recallTopK: 6, recallClueLimit: 8, recallCooldownMinutes: 0 }
    const svc = createMemoryService({ baseCfg, getCfg: () => baseCfg, setCfg: () => {}, clock: () => new Date('2027-01-01T12:20:00+08:00') })
    svc.bindSessionMode({ sessionId: 's-w', mode: 'work' })
    svc.stageStyle({ cardId: 'card-s', mode: 'work', body: '工作口吻共享卡：海边晚风是共同记忆的背景事实。' })
    svc.setStyle({ cardId: 'card-s', mode: 'work', status: 'applied', expectStyleVersion: 1 })
    const wp = await svc.preview({ query: '部署 发布 回归 检查清单 海边 晚风', sessionId: 's-w' })
    assert.equal(wp.mode, 'work')
    assert.ok(wp.top.some((x) => x.card.id === 'card-w'))
    assert.equal(wp.top.find((x) => x.card.id === 'card-s').card.body, '工作口吻共享卡：海边晚风是共同记忆的背景事实。')
    const cp = await svc.preview({ query: '部署 发布 回归 检查清单', sessionId: 's-new' })
    assert.equal(cp.mode, 'companion')
    assert.equal(cp.top.length, 0)
    assert.equal((await svc.preview({ query: '部署 发布', mode: 'companion' })).mode, 'companion')
  })

  await ok('27.5 自检修复回归：无模式预演拒绝、归属错配文风拒绝且不写账、新草稿不顶旧生效、原文变化标 stale、维护账按视图过滤', async () => {
    const root = superRoot('auditfix')
    seed(root)
    const baseCfg = { ...DEFAULT_CONFIG, root, recallEngine: 'keyword', recallTopK: 6, recallCooldownMinutes: 0 }
    const svc = createMemoryService({ baseCfg, getCfg: () => baseCfg, setCfg: () => {}, clock: () => new Date('2027-01-01T12:30:00+08:00') })
    // 任何模式读取都不允许缺失/非法模式静默退化成全量
    assert.throws(() => svc.preview({ query: '部署 发布' }), /回忆测试必须带上模式或会话/)
    assert.throws(() => svc.preview({ query: '部署 发布', mode: 'shared' }), /模式不合法/)
    assert.throws(() => svc.library({ mode: 'bogus' }), /模式不合法/)

    // 归属错配的口吻仍在写账本之前拒绝：陪伴卡不造工作版，工作卡不造陪伴版。
    const stylePath = path.join(root, 'modes', 'style-versions.jsonl')
    assert.throws(() => svc.stageStyle({ cardId: 'card-c', mode: 'work', body: '不许给陪伴卡造工作文风' }), /陪伴卡只登记陪伴口吻/)
    assert.throws(() => svc.stageStyle({ cardId: 'card-w', mode: 'companion', body: '不许给工作卡造陪伴文风' }), /工作卡只登记工作口吻/)
    assert.equal(fs.existsSync(stylePath), false)

    // 阶段4：陪伴卡/工作卡可在各自这一侧登记与批准；草稿不生效，原文不变。
    const cDraft = svc.stageStyle({ cardId: 'card-c', mode: 'companion', body: '陪伴口吻草稿：今晚去海边分一块小蛋糕，风轻轻的。' })
    assert.equal(cDraft.row.status, 'draft')
    let cd = svc.libraryCard({ id: 'card-c', view: 'companion' }).card
    assert.equal(cd.body, '原文陪伴卡：今晚在海边分一块小蛋糕，风很轻。')
    assert.equal(cd.variants.companion.latest.status, 'draft')
    svc.setStyle({ cardId: 'card-c', mode: 'companion', status: 'applied', expectStyleVersion: 1 })
    cd = svc.libraryCard({ id: 'card-c', view: 'companion' }).card
    assert.equal(cd.body, '陪伴口吻草稿：今晚去海边分一块小蛋糕，风轻轻的。')
    assert.equal(cd.variants.companion.status, 'applied')
    const wDraft = svc.stageStyle({ cardId: 'card-w', mode: 'work', body: '工作口吻草稿：上线部署前先跑回归测试，检查清单后再发布。' })
    assert.equal(wDraft.row.status, 'draft')
    svc.setStyle({ cardId: 'card-w', mode: 'work', status: 'applied', expectStyleVersion: 1 })
    let wdCard = svc.libraryCard({ id: 'card-w', view: 'work' }).card
    assert.equal(wdCard.body, '工作口吻草稿：上线部署前先跑回归测试，检查清单后再发布。')
    assert.equal(fs.readFileSync(path.join(root, 'anchors', 'card-c.md'), 'utf8').includes('原文陪伴卡：今晚在海边分一块小蛋糕，风很轻。'), true)

    // 新草稿不顶旧生效版；批准后才换成新版本
    const v1 = '工作口吻 v1：同一张共享卡，认真核对。'
    const v2 = '工作口吻 v2：同一张共享卡，继续认真核对。'
    svc.stageStyle({ cardId: 'card-s', mode: 'work', body: v1 })
    svc.setStyle({ cardId: 'card-s', mode: 'work', status: 'applied', expectStyleVersion: 1 })
    svc.stageStyle({ cardId: 'card-s', mode: 'work', body: v2 })
    let wd = svc.libraryCard({ id: 'card-s', view: 'work' }).card
    assert.equal(wd.body, v1, '待核对 v2 不影响正在生效的 v1')
    assert.equal(wd.styleStatus, 'applied')
    let variants = svc.libraryCard({ id: 'card-s', view: 'shared' }).card.variants.work
    assert.equal(variants.status, 'applied')
    assert.equal(variants.applied, true)
    assert.equal(variants.effective.styleVersion, 1)
    assert.equal(variants.latest.status, 'draft')
    assert.equal(variants.latest.styleVersion, 2)
    svc.setStyle({ cardId: 'card-s', mode: 'work', status: 'applied', expectStyleVersion: 2 })
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'work' }).card.body, v2)

    // 原文变化：旧生效稿失效并原文兜底；新的待核对稿也不能生效
    const sharedPath = path.join(root, 'anchors', 'card-s.md')
    fs.writeFileSync(sharedPath, fs.readFileSync(sharedPath, 'utf8').replace('原文共享卡：', '原文共享卡（改）：'), 'utf8')
    svc.stageStyle({ cardId: 'card-s', mode: 'work', body: '基于新原文的 v3 草稿' })
    wd = svc.libraryCard({ id: 'card-s', view: 'work' }).card
    assert.match(wd.body, /原文共享卡（改）/, 'stale 必须原文兜底')
    variants = svc.libraryCard({ id: 'card-s', view: 'shared' }).card
    assert.equal(variants.variants.work.status, 'stale')
    assert.equal(variants.variants.work.applied, false)
    assert.equal(variants.variants.work.staleVersion.styleVersion, 2)
    assert.match(variants.variants.work.note, /原文已变化/)
    // 基于“新原文”登记的 v3 草稿可以批准，但旧 v2 不会复活
    svc.setStyle({ cardId: 'card-s', mode: 'work', status: 'applied', expectStyleVersion: 3 })
    assert.equal(svc.libraryCard({ id: 'card-s', view: 'work' }).card.body, '基于新原文的 v3 草稿')

    // 维护账按视图过滤：陪伴侧看不到工作卡的归档记录，工作视图可见
    svc.archiveCard({ cardId: 'card-w', reason: '测试归档' })
    const compMaint = svc.maintenanceInfo({ view: 'companion', mode: 'companion' })
    assert.ok(!compMaint.cards.some((c) => c.id === 'card-w'))
    assert.ok(!compMaint.logs.some((l) => l.cardId === 'card-w'))
    const workMaint = svc.maintenanceInfo({ view: 'work', mode: 'work' })
    assert.ok(workMaint.cards.some((c) => c.id === 'card-w' && c.status === 'archived'))
    assert.ok(workMaint.logs.some((l) => l.cardId === 'card-w'))
    assert.throws(() => svc.maintenanceInfo({ view: 'work', mode: 'companion' }), /陪伴模式不能查看/)
  })

  await ok('27.6 记忆核心严格随会话模式：工作/陪伴各只开本侧+共享视图，跨视图 API 拒绝，星图/维护账口径一致', () => {
    const root = superRoot('mode-scope')
    seed(root)
    const baseCfg = { ...DEFAULT_CONFIG, root, recallEngine: 'keyword' }
    const svc = createMemoryService({ baseCfg, getCfg: () => baseCfg, setCfg: () => {}, clock: () => new Date('2027-01-01T12:40:00+08:00') })

    // 不传 view 时按模式落到自己的主视图，不再默认拿到全部可读卡。
    const work = svc.library({ mode: 'work' })
    assert.equal(work.view, 'work')
    assert.equal(work.total, 3)
    assert.deepEqual(work.cards.map((c) => c.id).sort(), ['card-s', 'card-w', 'know-w'])
    assert.ok(!work.cards.some((c) => c.id === 'card-c' || c.id === 'card-u'))
    const comp = svc.library({ mode: 'companion' })
    assert.equal(comp.view, 'companion')
    assert.equal(comp.total, 2)
    assert.deepEqual(comp.cards.map((c) => c.id).sort(), ['card-c', 'card-s'])
    assert.ok(!comp.cards.some((c) => c.id === 'card-w' || c.id === 'know-w' || c.id === 'card-u'))

    // 两类模式的星图吃同一份 libraryRows 投影，工作侧不再出现陪伴星，陪伴侧不再出现工作星。
    const wmap = svc.libraryMap({ mode: 'work' })
    assert.deepEqual(wmap.cards.map((c) => c.id).sort(), ['card-s', 'card-w', 'know-w'])
    assert.ok(!wmap.cards.some((c) => c.id === 'card-c' || c.id === 'card-u'))
    const cmap = svc.libraryMap({ mode: 'companion' })
    assert.deepEqual(cmap.cards.map((c) => c.id).sort(), ['card-c', 'card-s'])
    assert.ok(!cmap.cards.some((c) => c.id === 'card-w' || c.id === 'know-w' || c.id === 'card-u'))

    // 跨模式视图在 API 层拒绝，而不是靠前端藏按钮。
    assert.throws(() => svc.library({ mode: 'work', view: 'companion' }), /工作模式不能查看陪伴记忆视图/)
    assert.throws(() => svc.library({ mode: 'companion', view: 'work' }), /陪伴模式不能查看工作记忆视图/)
    assert.throws(() => svc.libraryCard({ mode: 'work', view: 'companion', id: 'card-c' }), /工作模式不能查看陪伴记忆视图/)
    assert.throws(() => svc.libraryMap({ mode: 'companion', view: 'work' }), /陪伴模式不能查看工作记忆视图/)
    assert.throws(() => svc.maintenanceInfo({ mode: 'work', view: 'companion' }), /工作模式不能查看陪伴记忆的维护账/)
    assert.throws(() => svc.maintenanceInfo({ mode: 'companion', view: 'work' }), /陪伴模式不能查看工作记忆的维护账/)

    // 绑定工作模式的会话自动按工作侧取数；共享视图仍只给共享卡。
    svc.bindSessionMode({ sessionId: 's-work-ui', mode: 'work' })
    const bound = svc.library({ sessionId: 's-work-ui' })
    assert.equal(bound.mode, 'work')
    assert.equal(bound.view, 'work')
    assert.deepEqual(bound.cards.map((c) => c.id).sort(), ['card-s', 'card-w', 'know-w'])
    assert.equal(svc.library({ mode: 'work', view: 'shared' }).total, 1)
    assert.equal(svc.library({ mode: 'companion', view: 'shared' }).total, 1)
  })

  await ok('27.7 星图颜色按归属、形状按种类：陪伴暖金/工作冷蓝/共享淡紫，记忆卡圆点/知识卡菱形，图例与旧数据兼容', async () => {
    let captured = null
    const oldWindow = globalThis.window
    try {
      globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
      await import(pathToFileURL(path.resolve(import.meta.dirname, '../client.js')).href + '?star-tone=' + Date.now())
    } finally {
      if (oldWindow === undefined) delete globalThis.window
      else globalThis.window = oldWindow
    }
    assert.ok(captured, 'client.js 应注册模块')
    const stub = new Proxy({ createElement: () => null, Component: class { constructor(props) { this.props = props } } }, { get(t, k) { return k in t ? t[k] : () => {} } })
    const mod = captured.factory((name) => { if (name === 'react') return stub; throw new Error('unexpected require ' + name) })
    const ex = mod.__test
    assert.equal(ex.starToneOf({ kind: 'knowledge', modeBucket: 'companion' }), 'companion')
    assert.equal(ex.starToneOf({ kind: 'anchor', modeBucket: 'work' }), 'work')
    assert.equal(ex.starToneOf({ kind: 'anchor', modeBucket: 'shared' }), 'shared')
    assert.equal(ex.starToneOf({ kind: 'anchor' }), 'memory', '旧数据无归属时按记忆卡暖金回退')
    assert.equal(ex.starToneOf({ kind: 'knowledge' }), 'knowledge', '旧数据无归属时按知识卡冷蓝回退')
    assert.deepEqual(ex.starToneRgb({ kind: 'anchor', modeBucket: 'companion' }), [255, 216, 148])
    assert.deepEqual(ex.starToneRgb({ kind: 'knowledge', modeBucket: 'work' }), [126, 196, 255])
    assert.deepEqual(ex.starToneRgb({ kind: 'anchor', modeBucket: 'shared' }), [224, 205, 255])
    assert.deepEqual(ex.starToneRgb({ kind: 'knowledge' }), [158, 212, 255])
    assert.deepEqual(ex.starToneRgb('knowledge'), [158, 212, 255], '旧调用仍可用 kind 字符串')

    const compCluster = { name: '陪伴团', seed: 7, bucketCounts: { companion: 3, work: 0, shared: 0 }, items: [{ kind: 'anchor', modeBucket: 'companion' }] }
    const compProfile = ex.starBucketProfile(compCluster)
    assert.equal(compProfile.temperature, 'companion')
    assert.equal(compProfile.companionShare, 1)
    const compLayers = ex.starMistLayers(compCluster)
    assert.ok(compLayers.length > 0 && compLayers.every((l) => l.temperature === 'companion'))
    const mixedCluster = { name: '工作团', seed: 9, bucketCounts: { companion: 1, work: 2, shared: 1 }, items: [] }
    assert.equal(ex.starBucketProfile(mixedCluster).temperature, 'work')
    assert.deepEqual(new Set(ex.starMistLayers(mixedCluster).map((l) => l.temperature)), new Set(['companion', 'work', 'shared']))
    const legacyCluster = { name: '旧团', seed: 3, items: [{ kind: 'anchor' }, { kind: 'knowledge' }] }
    assert.equal(ex.starBucketProfile(legacyCluster), null, '无归属旧数据继续走暖冷旧配方')

    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../client.js'), 'utf8')
    assert.match(src, /function starSprite\(card, weight, aura\)/)
    assert.match(src, /if \(!aura && kind === 'knowledge'\) \{/)
    assert.match(src, /g\.moveTo\(center, center - radius\)/)
    assert.match(src, /const sprite = starSprite\(s\.card, w, false\)/)
    assert.match(src, /ctx\.strokeStyle = starRgba\(starToneRgb\(hot\.card\), 0\.92\)/)
    assert.match(src, /\.ymc-legend-dot\.shared\{/)
    assert.match(src, /圆点=记忆卡、菱形=知识卡/)
    assert.match(src, /暖金=陪伴、冷蓝=工作、淡紫=共享/)
  })

  console.log(`  ✓ Step 27 阶段3前端接口测试全过（${passed} 组）`)
} finally {
  // 临时库保留在系统临时目录；不触碰任何真实记忆库。
}

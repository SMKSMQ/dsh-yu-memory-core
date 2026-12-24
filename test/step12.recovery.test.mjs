// Step 12 运行与恢复自测：
// 12.1 自动事件持久化（重启仍在、白名单、只留最近若干条）
// 12.2 手动初筛（幂等、不改长期卡）
// 12.3 备份列表与逐文件指纹校验
// 12.4 整库恢复（先留安全备份、移走快照后新增的业务文件、失败保护）
// 12.5 HTTP 接口与前端入口静态回归
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { ensureRoot, writeNewFile, readJsonl } from '../lib/boundary.js'
import { DEFAULT_CONFIG } from '../lib/contract.js'
import { effectiveConfig } from '../lib/configpanel.js'
import { addCandidate, addJournalEntry } from '../lib/capture.js'
import { addPending, listPending } from '../lib/pending.js'
import { backupStore, listBackups, verifyBackup, restoreBackup } from '../lib/maintain.js'
import { screenNow } from '../lib/routine.js'
import { appendAutoEvent, readRecentAutoEvents, sanitizeAutoEvent, EVENTS_LOG, MAX_VISIBLE_EVENTS } from '../lib/events.js'
import { createMemoryService, handleMemoryApi, API_PREFIX } from '../lib/webapi.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const CLIENT = fs.readFileSync(path.join(PLUGIN_DIR, 'client.js'), 'utf8')

let passed = 0
async function ok(name, fn) {
  try {
    await fn()
    passed++
    console.log('PASS', name)
  } catch (e) {
    console.error('FAIL', name, '-', e.stack || e.message)
    process.exitCode = 1
  }
}
async function withRoot(fn, prefix = 'yu-memory-step12-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  ensureRoot(root)
  try { return await fn(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
function anchorText(id, body) {
  return ['---', `id: ${id}`, 'title: ' + id, 'weight: 4', 'tone: 认真', 'topic: 测试', 'status: active', 'exempt: none', 'createdAt: 2026-12-24T10:00:00+08:00', '---', '', body, ''].join('\n')
}
function makeService(root, clockRef, persist = true) {
  const baseCfg = { ...DEFAULT_CONFIG, root }
  let cfg = effectiveConfig(baseCfg, root)
  const persisted = []
  const service = createMemoryService({
    baseCfg,
    getCfg: () => cfg,
    setCfg: (next) => { cfg = next },
    clock: () => new Date(clockRef.value),
    getLive: () => ({ lastAutoRecallAt: null }),
    getEvents: () => persisted.slice(-MAX_VISIBLE_EVENTS),
    getStartup: () => ({ ok: true, webApi: { installed: true, prefix: API_PREFIX } }),
    recordEvent: (ev) => {
      const saved = persist ? appendAutoEvent(root, ev) : sanitizeAutoEvent(ev)
      persisted.push(saved)
      return saved
    },
  })
  return { service, persisted, baseCfg }
}
async function callApi(service, method, apiPath, { body, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body)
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
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null }
}
const POST_HEADERS = { origin: 'http://127.0.0.1:61579', 'x-yu-memory-ui': '1', 'content-type': 'application/json' }

await ok('12.1 自动事件持久化：重启后仍在、只留白名单摘要、默认最多取最近 50 条', async () => {
  await withRoot(async (root) => {
    appendAutoEvent(root, { type: 'heart-reflect', at: '2026-12-24T11:00:00+08:00', added: 1, wakes: 2, text: '不该落盘的心里话', whispers: ['心声原文'] })
    appendAutoEvent(root, { type: 'manual-screen', at: '2026-12-24T11:01:00+08:00', forDay: '2026-12-24', nominations: 2, carriedOver: 1, journalFound: true, body: '候选正文也不该落盘' })
    const raw = fs.readFileSync(path.join(root, ...EVENTS_LOG.split('/')), 'utf8')
    assert.ok(!raw.includes('不该落盘的心里话'))
    assert.ok(!raw.includes('心声原文'))
    assert.ok(!raw.includes('候选正文也不该落盘'))
    const rows = readRecentAutoEvents(root)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].type, 'heart-reflect')
    assert.equal(rows[0].added, 1)
    assert.equal('text' in rows[0], false)
    assert.equal('whispers' in rows[0], false)
    assert.equal(rows[1].type, 'manual-screen')
    assert.equal(rows[1].nominations, 2)
    assert.equal(rows[1].journalFound, true)
    assert.equal(readRecentAutoEvents(root, { limit: 1 }).length, 1)
    assert.equal(readRecentAutoEvents(root, { limit: 1 })[0].type, 'manual-screen')
    for (let i = 0; i < 55; i++) appendAutoEvent(root, { type: 'auto-recall', at: new Date(Date.parse('2026-12-24T12:00:00+08:00') + i * 1000).toISOString(), n: i })
    const tail = readRecentAutoEvents(root)
    assert.equal(tail.length, MAX_VISIBLE_EVENTS)
    assert.equal(tail[tail.length - 1].n, 54)
    assert.equal(tail[0].n, 5)
    assert.equal(readJsonl(root, EVENTS_LOG).length, 57)
  })
})

await ok('12.2 手动初筛：只读当天原料，只登记不转正；同日重复点不追加日志也不再发事件', async () => {
  await withRoot(async (root) => {
    const now = '2026-12-24T19:20:00+08:00'
    addJournalEntry(root, { eventId: 'e-screen', text: '今晚聊了运行与恢复', at: now })
    const c = addCandidate(root, { eventId: 'e-screen', title: '今晚的候选', body: '候选正文', createdAt: now, weightHint: 3 })
    const candFile = path.join(root, 'candidates', '2026-12-24.jsonl')
    const candBefore = fs.readFileSync(candFile, 'utf8')
    const activeBefore = fs.existsSync(path.join(root, 'anchors')) ? fs.readdirSync(path.join(root, 'anchors')).sort() : []
    const clockRef = { value: now }
    const { service, persisted } = makeService(root, clockRef)
    const first = service.screenNow()
    assert.equal(first.screened, true)
    assert.equal(first.forDay, '2026-12-24')
    assert.ok(first.nominations >= 1)
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].type, 'manual-screen')
    assert.equal(persisted[0].nominations, first.nominations)
    assert.equal(fs.readFileSync(candFile, 'utf8'), candBefore, '初筛只登记，不应改候选账本')
    assert.deepEqual(fs.existsSync(path.join(root, 'anchors')) ? fs.readdirSync(path.join(root, 'anchors')).sort() : [], activeBefore, '初筛不转正任何卡')
    const logsAfterFirst = fs.readdirSync(path.join(root, 'logs')).sort().map((f) => [f, fs.statSync(path.join(root, 'logs', f)).size])
    clockRef.value = '2026-12-24T19:25:00+08:00'
    const second = service.screenNow()
    assert.equal(second.screened, false)
    assert.equal(second.alreadyScreened, true)
    assert.equal(second.skipped, false)
    assert.match(second.message, /已经初筛登记过/)
    assert.equal(persisted.length, 1, '重复点不应再发 manual-screen 事件')
    assert.deepEqual(fs.readdirSync(path.join(root, 'logs')).sort().map((f) => [f, fs.statSync(path.join(root, 'logs', f)).size]), logsAfterFirst, '重复点不应再追写任何日志')
    assert.ok(c.id)
  })
})

await ok('12.3 备份列表与校验：只增不删、带 sha256、校验不改记忆库', async () => {
  await withRoot(async (root) => {
    writeNewFile(root, 'anchors/old.md', anchorText('old', '原来的正文'))
    const clockRef = { value: '2026-12-24T19:30:00+08:00' }
    const { service } = makeService(root, clockRef)
    const made = service.backup({ label: '晚饭后手动' })
    assert.ok(made.files >= 2)
    assert.match(made.message, /备份完成/)
    const list = service.backups()
    assert.equal(list.backups.length, 1)
    const b = list.backups[0]
    assert.equal(b.label, '晚饭后手动')
    assert.equal(b.hasHashes, true)
    assert.equal(b.legacy, false)
    assert.equal(b.files, made.files)
    assert.ok(b.createdAt && b.bytes > 0)
    assert.ok(!JSON.stringify(list).includes('原来的正文'), '列表只发元数据，不吐正文')
    clockRef.value = '2026-12-24T19:31:00+08:00'
    const second = service.backup({ label: '再留一份' })
    assert.equal(second.files, made.files)
    assert.equal(service.backups().backups.length, 2, '再次备份新增，不覆盖旧快照')
    const before = fs.readFileSync(path.join(root, 'anchors', 'old.md'), 'utf8')
    const v = service.verifyBackup({ name: b.name })
    assert.equal(v.ok, true)
    assert.equal(v.legacy, false)
    assert.ok(v.checkedHashes >= 2)
    assert.match(v.message, /通过|一致|完好/)
    assert.equal(fs.readFileSync(path.join(root, 'anchors', 'old.md'), 'utf8'), before, '校验只读')
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'backups', b.name, 'BACKUP.json'), 'utf8'))
    assert.ok(manifest.items.some((it) => it.path === 'anchors/old.md' && /^[a-f0-9]{64}$/.test(it.sha256)))
  })
})

await ok('12.4 恢复安全闸：篡改过的快照校验失败、拒绝恢复；错口令/非法名都不动当前库', async () => {
  await withRoot(async (root) => {
    writeNewFile(root, 'anchors/old.md', anchorText('old', '原来的正文'))
    const clockRef = { value: '2026-12-24T19:40:00+08:00' }
    const { service } = makeService(root, clockRef)
    service.backup({ label: '会被篡改' })
    const name = service.backups().backups[0].name
    const snapFile = path.join(root, 'backups', name, 'anchors', 'old.md')
    fs.writeFileSync(snapFile, anchorText('old', '被改得面目全非'), 'utf8')
    const memory = path.join(root, 'anchors', 'old.md')
    fs.writeFileSync(memory, anchorText('old', '当前真实内容'), 'utf8')
    const before = fs.readFileSync(memory, 'utf8')
    const v = service.verifyBackup({ name })
    assert.equal(v.ok, false)
    assert.ok(v.issues.length >= 1)
    assert.throws(() => service.restoreBackup({ name, confirm: '恢复' }), /校验未通过|哈希|大小/)
    assert.equal(fs.readFileSync(memory, 'utf8'), before)
    assert.equal(listPending(root).length, 0)
    clockRef.value = '2026-12-24T19:41:00+08:00'
    service.backup({ label: '好的快照' })
    const good = service.backups().backups.find((b) => b.label === '好的快照').name
    assert.throws(() => service.restoreBackup({ name: good, confirm: '好的' }), /缺少恢复确认/)
    assert.throws(() => service.restoreBackup({ name: good, confirm: ' 恢复 ' }), /缺少恢复确认/)
    assert.throws(() => service.restoreBackup({ name: '../outside', confirm: '恢复' }), /备份名不合法/)
    assert.throws(() => service.restoreBackup({ name: 'backup-不存在', confirm: '恢复' }), /不存在|未找到|找不到/)
    assert.equal(fs.readFileSync(memory, 'utf8'), before)
  })
})

await ok('12.5 整库恢复：先留「恢复前自动」安全备份，旧快照不删，回退改动并移走快照后的新增文件', async () => {
  await withRoot(async (root) => {
    writeNewFile(root, 'anchors/old.md', anchorText('old', '原来的正文'))
    addPending(root, { title: '快照前就有的挂念', clues: '旧挂念', sourceEventId: 'p-old' }, { now: new Date('2026-12-24T19:00:00+08:00') })
    const clockRef = { value: '2026-12-24T20:00:00+08:00' }
    const { service, persisted } = makeService(root, clockRef)
    service.backup({ label: '恢复基准' })
    const snap = service.backups().backups[0].name
    // 快照之后：改旧卡、加新卡、加新挂念
    fs.writeFileSync(path.join(root, 'anchors', 'old.md'), anchorText('old', '后来改过的正文'), 'utf8')
    writeNewFile(root, 'anchors/new.md', anchorText('new', '快照之后才长出来的卡'))
    addPending(root, { title: '快照之后的新挂念', clues: '新挂念', sourceEventId: 'p-new' }, { now: new Date('2026-12-24T20:05:00+08:00') })
    clockRef.value = '2026-12-24T20:10:00+08:00'
    const r = service.restoreBackup({ name: snap, confirm: '恢复' })
    assert.equal(r.ok, true)
    assert.ok(r.restoredFiles >= 2)
    assert.ok(r.removedExtraFiles.includes('anchors/new.md'))
    assert.ok(!r.removedExtraFiles.includes('pending/pending.jsonl'), '快照里原本就有的挂念账应回退内容，不是删文件')
    assert.match(r.message, /恢复前自动/)
    // 原子恢复
    assert.match(fs.readFileSync(path.join(root, 'anchors', 'old.md'), 'utf8'), /原来的正文/)
    assert.ok(!fs.readFileSync(path.join(root, 'anchors', 'old.md'), 'utf8').includes('后来改过'))
    assert.equal(fs.existsSync(path.join(root, 'anchors', 'new.md')), false)
    const pend = listPending(root)
    assert.equal(pend.length, 1)
    assert.equal(pend[0].title, '快照前就有的挂念')
    // 旧快照与安全备份都在
    const names = service.backups().backups.map((b) => b.label || b.name)
    assert.ok(names.some((n) => n === '恢复基准'))
    const safety = service.backups().backups.find((b) => String(b.label).includes('恢复前自动'))
    assert.ok(safety, '应自动留下恢复前安全备份')
    // 安全备份里应有恢复前那一刻改过的旧卡与新增挂念
    const safetyText = fs.readFileSync(path.join(root, safety.dir, 'anchors', 'old.md'), 'utf8')
    assert.match(safetyText, /后来改过的正文/)
    assert.ok(fs.readFileSync(path.join(root, safety.dir, 'pending', 'pending.jsonl'), 'utf8').includes('快照之后的新挂念'))
    // 恢复事件：旧事件随快照回退，但本次 restore-backup 被追加
    const ev = readRecentAutoEvents(root)
    assert.equal(ev[ev.length - 1].type, 'restore-backup')
    assert.equal(ev[ev.length - 1].files, r.restoredFiles)
    assert.ok(persisted.some((e) => e.type === 'restore-backup'))
  })
})

await ok('12.6 HTTP 路由：GET /backups；POST 校验/初筛/恢复均需同源头且返回可读消息', async () => {
  await withRoot(async (root) => {
    writeNewFile(root, 'anchors/old.md', anchorText('old', '接口测试正文'))
    const clockRef = { value: '2026-12-24T20:20:00+08:00' }
    const { service } = makeService(root, clockRef)
    addJournalEntry(root, { eventId: 'e-api', text: '接口初筛原料', at: clockRef.value })
    const made = await callApi(service, 'POST', '/actions/backup', { body: { label: '接口留档' }, headers: POST_HEADERS })
    assert.equal(made.status, 200)
    assert.equal(made.json.ok, true)
    assert.match(made.json.data.message, /备份完成/)
    const blocked = await callApi(service, 'POST', '/actions/verify-backup', { body: { name: 'x' }, headers: { origin: 'http://127.0.0.1:61579', 'content-type': 'application/json' } })
    assert.equal(blocked.status, 403)
    const list = await callApi(service, 'GET', '/backups')
    assert.equal(list.status, 200)
    assert.equal(list.json.data.backups.length, 1)
    const name = list.json.data.backups[0].name
    const verify = await callApi(service, 'POST', '/actions/verify-backup', { body: { name }, headers: POST_HEADERS })
    assert.equal(verify.status, 200)
    assert.equal(verify.json.data.ok, true)
    assert.match(verify.json.data.message, /通过|一致|完好/)
    const scr1 = await callApi(service, 'POST', '/actions/screen-now', { body: {}, headers: POST_HEADERS })
    assert.equal(scr1.status, 200)
    assert.equal(scr1.json.data.screened, true)
    const scr2 = await callApi(service, 'POST', '/actions/screen-now', { body: {}, headers: POST_HEADERS })
    assert.equal(scr2.status, 200)
    assert.equal(scr2.json.data.alreadyScreened, true)
    const bad = await callApi(service, 'POST', '/actions/restore-backup', { body: { name, confirm: '' }, headers: POST_HEADERS })
    assert.ok(bad.status >= 400)
    const restored = await callApi(service, 'POST', '/actions/restore-backup', { body: { name, confirm: '恢复' }, headers: POST_HEADERS })
    assert.equal(restored.status, 200)
    assert.equal(restored.json.data.ok, true)
    assert.match(restored.json.data.message, /已从/)
    const status = await callApi(service, 'GET', '/status')
    assert.equal(status.status, 200)
    assert.equal(Array.isArray(status.json.data.automation.events), true)
    assert.ok(status.json.data.automation.events.some((e) => e.type === 'restore-backup'))
    const evs = readRecentAutoEvents(root)
    // 快照之后的 manual-screen 随整库回退回快照时点，本次 restore-backup 事件则被追加保留。
    assert.ok(evs.some((e) => e.type === 'restore-backup'), '事件日志应有 restore-backup')
    assert.ok(!evs.some((e) => e.type === 'manual-screen'), '快照之后的事件应随恢复回退')
  })
})

await ok('12.7 前端静态回归：运行与设置里有备份列表、手动初筛、恢复双确认与可读事件标签', async () => {
  for (const s of [
    'function BackupManager({ version, notify, bump })',
    "useResource('/backups', version)",
    "api('/actions/verify-backup', { name })",
    "api('/actions/restore-backup', { name: target, confirm: '恢复' })",
    "phrase.trim() === '恢复'",
    'id: \'ymc-restore-confirm-input\'',
    '确认整库恢复',
    '恢复前自动',
    '旧快照（无 sha256 指纹，仅核对存在与大小）',
    "'screen-now': '/actions/screen-now'",
    "runAction('screen-now')",
    '手动初筛',
    '最近自动事件',
    '重开客户端也还能查到',
    "'manual-screen':",
    "'restore-backup':",
  ]) {
    assert.ok(CLIENT.includes(s), 'client.js 缺少：' + s)
  }
  assert.ok(!CLIENT.includes('dangerouslySetInnerHTML'))
  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8')
  for (const r of ['/backups', '/actions/verify-backup', '/actions/restore-backup', '/actions/screen-now']) {
    const web = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'webapi.js'), 'utf8')
    assert.ok(web.includes(r), 'webapi.js 缺少路由：' + r)
  }
})

console.log(`\nstep12 tests: ${passed} passed`)

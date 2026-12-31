// Step 22 WM-1 近期状态层：3–8 行、带来源与有效期、只追加快照、可回退、过期不冒充现在、开场/话题切换才注入。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import { addPending } from '../lib/pending.js'
import {
  WM1_LOG_PATH, WM1_MAX_HINT_CHARS, Wm1Error, writeRecentState, rollbackRecentState, recentStateAt,
  formatRecentStateReport, formatRecentStateHistory, listRecentStateSnapshots, buildRecentStateHint,
  isRecentStateTopicSwitch, isCurrentAt,
} from '../lib/wm1.js'
import { installAutoHooks } from '../lib/routine.js'

const log = (s) => console.log('  ✓ ' + s)
const roots = []
let passed = 0
function ok(name, fn) { fn(); passed += 1; log(name) }
async function okAsync(name, fn) { await fn(); passed += 1; log(name) }
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-wm1-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
const T = (s) => new Date(s)
function putCard(root, id, { title, body, clues = [], kind = 'anchor' }) {
  const dir = path.join(root, kind === 'knowledge' ? 'knowledge/entries' : 'anchors')
  fs.mkdirSync(dir, { recursive: true })
  const fm = ['---', `id: "${id}"`, `title: ${JSON.stringify(title)}`, 'weight: 3', 'tone: ""', 'topic: "测试"', 'scene: ""', 'tag: ""', `clues: ${JSON.stringify(clues)}`, 'eventId: "test"', 'createdAt: "2026-12-31T00:00:00Z"', 'status: active', 'exempt: "none"', 'supersedes: ""', 'supersededBy: ""', '---', '', body, ''].join('\n')
  fs.writeFileSync(path.join(dir, id + '.md'), fm, 'utf8')
}
function expectCode(fn, code) {
  let err = null
  try { fn() } catch (e) { err = e }
  assert.ok(err, `应该抛 ${code}`)
  assert.equal(err.name, 'Wm1Error')
  assert.equal(err.code, code)
  assert.ok(err instanceof Wm1Error)
}

try {
  const base = freshRoot('state')
  putCard(base, 'card-ok', { title: '高铁回江城', clues: ['江城', '高铁'], body: '用户下午三点多坐高铁回江城。' })
  const p = addPending(base, { title: '到江城报平安', sourceEventId: 'pend-src' }, { now: T('2026-12-31T10:00:00+08:00') })
  const now = T('2026-12-31T12:00:00+08:00')
  const items = [
    { slot: 'recent', text: '用户下午三点多的高铁回江城。', sourceType: 'stated', sourceEventId: 'evt-1', cardId: 'card-ok', validFrom: '2026-12-31T08:00:00+08:00', validUntil: '2026-12-31T23:59:00+08:00' },
    { slot: 'plans', text: '下午出门前要收行李、带硬盘。', sourceType: 'inferred', sourceEventId: 'evt-2', validFrom: '2026-12-31T08:00:00+08:00', validUntil: '2026-12-31T15:00:00+08:00' },
    { slot: 'pending', text: '到江城记得报平安。', sourceType: 'stated', pendingId: p.id, validFrom: '2026-12-31T08:00:00+08:00', validUntil: '2027-01-01T00:00:00+08:00' },
    { slot: 'recent', text: '过期的旧状态', sourceType: 'stated', sourceEventId: 'evt-old', validFrom: '2026-12-30T08:00:00+08:00', validUntil: '2026-12-30T12:00:00+08:00' },
    { slot: 'plans', text: '还没到生效时间的状态', sourceType: 'inferred', sourceEventId: 'evt-future', validFrom: '2027-01-01T00:00:00+08:00', validUntil: '2027-01-02T00:00:00+08:00' },
  ]

  ok('22.1 写入整份快照：只追加到 state/wm1.jsonl，来源/说明/有效期齐全', () => {
    const w = writeRecentState(base, { items, reason: '下午出行前更新', now })
    assert.match(w.snapshotId, /^wm1-\d{8}-\d{6}-/)
    assert.equal(w.activeCount, 3)
    const file = path.join(base, WM1_LOG_PATH)
    assert.ok(fs.existsSync(file))
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    const rec = JSON.parse(lines[0])
    assert.equal(rec.kind, 'wm1')
    assert.equal(rec.version, 1)
    assert.equal(rec.author, '助手')
    assert.equal(rec.reason, '下午出行前更新')
    assert.equal(rec.replaces, null)
    assert.equal(rec.restoredFrom, null)
    assert.equal(rec.items.length, 5)
    assert.equal(rec.items[0].sourceEventId, 'evt-1')
    assert.equal(rec.items[0].cardId, 'card-ok')
    assert.equal(rec.items[2].pendingId, p.id)
    assert.equal(rec.items[1].sourceType, 'inferred')
    assert.ok(Date.parse(rec.items[0].validUntil) > Date.parse(rec.items[0].validFrom))
    log('3–8 行快照落盘，推断条目标了 inferred，来源指针都保留')
  })

  ok('22.2 当前视图：只算生效期内的；过期与未生效不冒充现在、不进入提示', () => {
    const nowView = recentStateAt(base, { now })
    assert.equal(nowView.hasState, true)
    assert.equal(nowView.currentCount, 3)
    assert.equal(nowView.expiredCount, 1)
    assert.equal(nowView.futureCount, 1)
    assert.equal(nowView.items.length, 3)
    assert.deepEqual(nowView.items.map((x) => x.text), items.slice(0, 3).map((x) => x.text))
    assert.equal(isCurrentAt(nowView.items[0], now), true)
    assert.equal(isCurrentAt(items[3], now), false)
    const hint = buildRecentStateHint(base, { now })
    assert.ok(hint.includes('只是语境提示，不是事实依据'))
    assert.ok(hint.includes('[近况｜用户说的]'))
    assert.ok(hint.includes('[有效计划｜我猜的·待确认]'))
    assert.ok(hint.includes('[要紧挂念｜用户说的]'))
    assert.ok(hint.includes('来源：卡 card-ok'))
    assert.ok(hint.includes('来源：挂念 ' + p.id))
    assert.ok(!hint.includes('过期的旧状态'))
    assert.ok(!hint.includes('还没到生效时间的状态'))
    const report = formatRecentStateReport(base, { now })
    assert.ok(!report.includes('过期的旧状态'))
    assert.ok(report.includes('另有 1 条已过期、1 条尚未生效'))
    const full = formatRecentStateReport(base, { now, includeExpired: true })
    assert.ok(full.includes('（已过期）'))
    assert.ok(full.includes('（未生效）'))
    const later = recentStateAt(base, { now: T('2026-12-31T16:00:00+08:00') })
    assert.equal(later.items.some((x) => x.text === items[1].text), false, '计划过期后不再展示')
    assert.equal(later.currentCount, 2)
    log('过期/未生效被过滤；有效条目带来源标签与有效期')
  })

  ok('22.3 参数校验：行数、文本上限、来源必填、来源可查、有效期顺序', () => {
    const r = freshRoot('validate')
    putCard(r, 'card-ok', { title: '有效卡', body: '是真的卡。' })
    const one = { slot: 'recent', text: '一条', sourceType: 'stated', sourceEventId: 'e', validUntil: '2026-12-31T23:00:00+08:00' }
    expectCode(() => writeRecentState(r, { items: [one, { ...one, text: '两条' }], now }), 'WM1_ITEMS_RANGE')
    expectCode(() => writeRecentState(r, { items: Array.from({ length: 9 }, (_, i) => ({ ...one, text: '第' + i + '条' })), now }), 'WM1_ITEMS_RANGE')
    const mk = (over) => Array.from({ length: 3 }, (_, i) => ({ ...one, text: '第' + i + '条', ...over }))
    expectCode(() => writeRecentState(r, { items: mk({ slot: 'other' }), now }), 'WM1_INVALID')
    expectCode(() => writeRecentState(r, { items: mk({ sourceType: 'guess' }), now }), 'WM1_INVALID')
    expectCode(() => writeRecentState(r, { items: mk({ sourceEventId: '' }), now }), 'WM1_SOURCE_MISSING')
    expectCode(() => writeRecentState(r, { items: mk({ cardId: 'no-such-card' }), now }), 'WM1_CARD_NOT_FOUND')
    expectCode(() => writeRecentState(r, { items: mk({ pendingId: 'pend-nope' }), now }), 'WM1_PENDING_NOT_FOUND')
    expectCode(() => writeRecentState(r, { items: mk({ text: '长'.repeat(81) }), now }), 'WM1_INVALID')
    expectCode(() => writeRecentState(r, { items: mk({ validFrom: '2026-12-31T12:00:00+08:00', validUntil: '2026-12-31T11:00:00+08:00' }), now }), 'WM1_INVALID')
    expectCode(() => writeRecentState(r, { items: mk({ validUntil: '' }), now }), 'WM1_INVALID')
    assert.equal(fs.existsSync(path.join(r, WM1_LOG_PATH)), false, '校验失败不落盘')
    const w = writeRecentState(r, { items: mk({ cardId: 'card-ok', sourceEventId: undefined }), now })
    assert.equal(w.snapshot.items.length, 3)
    log('非法写入被拒且不落盘；有效卡号可作来源')
  })

  ok('22.4 回退 = 追加旧快照内容为新快照；旧行一字不动，历史可查', () => {
    const w2 = writeRecentState(base, {
      items: [
        { slot: 'recent', text: '改过的状态一', sourceType: 'stated', sourceEventId: 'e-new', validUntil: '2026-12-31T23:00:00+08:00' },
        { slot: 'plans', text: '改过的状态二', sourceType: 'inferred', sourceEventId: 'e-new', validUntil: '2026-12-31T23:00:00+08:00' },
        { slot: 'pending', text: '改过的状态三', sourceType: 'stated', pendingId: p.id, validUntil: '2026-12-31T23:00:00+08:00' },
      ],
      reason: '更新一版', now: T('2026-12-31T12:30:00+08:00'),
    })
    assert.equal(listRecentStateSnapshots(base, { limit: 10 }).length, 2)
    const linesBefore = fs.readFileSync(path.join(base, WM1_LOG_PATH), 'utf8').trim().split('\n')
    assert.equal(w2.snapshot.replaces, w2.snapshot.replaces && listRecentStateSnapshots(base, { limit: 10 })[1].id)
    const first = listRecentStateSnapshots(base, { limit: 10 }).at(-1)
    const rb = rollbackRecentState(base, { snapshotId: first.id, reason: '还是上一版对', now: T('2026-12-31T12:35:00+08:00') })
    assert.equal(rb.restoredFrom, first.id)
    assert.equal(rb.snapshot.restoredFrom, first.id)
    assert.equal(rb.snapshot.items.length, first.items.length)
    assert.deepEqual(rb.snapshot.items.map((x) => x.text), first.items.map((x) => x.text))
    const linesAfter = fs.readFileSync(path.join(base, WM1_LOG_PATH), 'utf8').trim().split('\n')
    assert.equal(linesAfter.length, linesBefore.length + 1)
    assert.equal(linesAfter[0], linesBefore[0], '最早一行原样不动')
    const snaps = listRecentStateSnapshots(base, { limit: 10 })
    assert.equal(snaps.length, 3)
    assert.equal(snaps[0].restoredFrom, first.id)
    assert.ok(snaps[0].replaces)
    assert.ok(formatRecentStateHistory(base, { limit: 10 }).includes('回退自 ' + first.id))
    assert.ok(formatRecentStateReport(base, { now: T('2026-12-31T12:36:00+08:00') }).includes('用户下午三点多的高铁回江城'))
    expectCode(() => rollbackRecentState(base, { snapshotId: 'wm1-nope', now }), 'WM1_SNAPSHOT_NOT_FOUND')
    log('回退不改历史，只追加一份带 restoredFrom 的新快照')
  })

  ok('22.5 注入只投当前几条：行数/字数上限与话题切换判定', () => {
    const r = freshRoot('hint')
    const longText = '这条状态说明比较长用来测试预算'.repeat(3).slice(0, 80)
    const many = Array.from({ length: 8 }, (_, i) => ({
      slot: i === 1 ? 'plans' : i === 2 ? 'pending' : 'recent',
      text: `${i + 1} ${longText}`,
      sourceType: i % 2 ? 'inferred' : 'stated',
      sourceEventId: 'evt-budget-' + i,
      validUntil: '2026-12-31T23:00:00+08:00',
    }))
    writeRecentState(r, { items: many, now })
    const h2 = buildRecentStateHint(r, { now, maxLines: 2 })
    assert.equal(h2.split('\n').length, 3)
    const hAll = buildRecentStateHint(r, { now })
    assert.ok(hAll.length <= WM1_MAX_HINT_CHARS, `提示 ${hAll.length} 超过预算 ${WM1_MAX_HINT_CHARS}`)
    assert.ok(hAll.split('\n').length <= 9)
    assert.equal(buildRecentStateHint(r, { now: T('2027-02-01T00:00:00+08:00') }), null, '全都过期时不注入')
    assert.equal(isRecentStateTopicSwitch('尾巴修好了吗', '尾巴现在能摇了吗'), false)
    assert.equal(isRecentStateTopicSwitch('尾巴修好了吗', '中午吃什么'), true)
    assert.equal(isRecentStateTopicSwitch('', '随便'), true)
    log('当前条数上限 8、总字数≤1200，过期后无提示；同话题不重复，换话题才重新提示')
  })

  await okAsync('22.6 pre-step 接线：开场/换话题注入近期状态，同话题续问不重复灌，不改召回', async () => {
    const r = freshRoot('wiring')
    const tw = T('2026-12-31T06:00:00+08:00')
    writeRecentState(r, {
      items: [
        { slot: 'recent', text: '用户今天下午三点多的车回江城。', sourceType: 'stated', sourceEventId: 'wire-1', validUntil: '2026-12-31T23:00:00+08:00' },
        { slot: 'plans', text: '下午要先收行李再出门。', sourceType: 'inferred', sourceEventId: 'wire-2', validUntil: '2026-12-31T15:00:00+08:00' },
        { slot: 'recent', text: '过期的感冒状态', sourceType: 'stated', sourceEventId: 'wire-old', validFrom: '2026-12-29T08:00:00+08:00', validUntil: '2026-12-30T23:00:00+08:00' },
      ],
      now: tw,
    })
    const cfg = { root: r, recallEngine: 'keyword', recallTopK: 2, recallCooldownMinutes: 0, recallMinRelevance: 0.1, autoRecall: true, autoOrganize: false, recallHook: false }
    const handlers = {}
    const ctx = { on(name, fn) { handlers[name] = fn }, effect() { return () => {} }, systemPrompt: { section() {}, context() {} } }
    installAutoHooks(ctx, () => cfg, { clock: () => tw })
    const agent = { id: 'session-wm1', session: { header: {} } }
    const call = async (text) => {
      const decision = { kind: 'allow', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }] }
      const out = await handlers['agent/pre-step']({ agent, signal: { aborted: false } }, async () => decision)
      return { out, json: JSON.stringify(out.messages) }
    }
    const t1 = await call('尾巴修好了吗')
    assert.ok(t1.json.includes('记忆核心 · 近期状态（只是语境提示'), '开场应注入 WM-1')
    assert.ok(t1.json.includes('用户今天下午三点多的车回江城'))
    assert.ok(t1.json.includes('我猜的·待确认'))
    assert.ok(!t1.json.includes('过期的感冒状态'), '过期状态不注入')
    const t2 = await call('那它现在能摇了吗')
    assert.ok(!t2.json.includes('记忆核心 · 近期状态（只是语境提示'), '指代续问算同话题/承接，不应再注 WM-1')
    const t3 = await call('中午吃什么好呢')
    assert.ok(t3.json.includes('记忆核心 · 近期状态（只是语境提示'), '换到无关话题时重新作语境提示')
    log('pre-step 开场注入、续问不重复、换话题再注入；过期条目不出现')
  })

  await okAsync('22.7 工具层：memory_recent_state 注册，读写/历史/回退可用，status 显示新账本', async () => {
    const r = freshRoot('tools')
    const mod = await import('../index.js')
    const tools = new Map()
    const ctx = { tools: { register: (t) => tools.set(t.name, t) }, systemPrompt: { section: () => () => {} } }
    mod.apply(ctx, { root: r })
    assert.equal(tools.has('memory_recent_state'), true)
    const tool = tools.get('memory_recent_state')
    const empty = await tool.execute({ action: 'read' })
    assert.match(empty.text, /还没有写过近期状态/)
    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /WM-1 近期状态层/)
    const items = [
      { slot: 'recent', text: '工具里写的近期状态一', sourceType: 'stated', sourceEventId: 'tool-w1', validFrom: '2026-01-01T00:00:00+08:00', validUntil: '2027-06-01T00:00:00+08:00' },
      { slot: 'plans', text: '工具里写的近期状态二', sourceType: 'inferred', sourceEventId: 'tool-w2', validFrom: '2026-01-01T00:00:00+08:00', validUntil: '2027-06-01T00:00:00+08:00' },
      { slot: 'pending', text: '工具里写的近期状态三', sourceType: 'stated', sourceEventId: 'tool-w3', validFrom: '2026-01-01T00:00:00+08:00', validUntil: '2027-06-01T00:00:00+08:00' },
    ]
    const w = await tool.execute({ action: 'write', items, reason: '工具层测试' })
    assert.match(w.text, /已写入近期状态快照 wm1-/)
    const id = /已写入近期状态快照 (wm1-[^\s（]+)/.exec(w.text)[1]
    const rd = await tool.execute({ action: 'read' })
    assert.ok(rd.text.includes('工具里写的近期状态一'))
    assert.ok(rd.text.includes('我猜的·待确认'))
    const hs = await tool.execute({ action: 'history' })
    assert.ok(hs.text.includes(id))
    const rb = await tool.execute({ action: 'rollback', snapshotId: id, reason: '工具层回退' })
    assert.match(rb.text, /已追加回退快照 wm1-/)
    assert.match(rb.text, /内容回到 /)
    const bad = await tool.execute({ action: 'nope' })
    assert.match(bad.text, /近期状态没办成/)
    log('新工具注册、写入/读/历史/回退均可用；坏 action 返回可读错误')
  })
} finally {
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch {} }
}

console.log(`\n通过 ${passed} 项`)

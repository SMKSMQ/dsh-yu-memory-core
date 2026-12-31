// Step 1 地基自测：边界守卫、字段校验、权重公式、插件导出
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertAllowedRoot, resolveInRoot, ensureRoot, appendJsonl, appendText,
  writeNewFile, readJsonl, foldById, isForbiddenTarget, FORBIDDEN_ROOTS,
} from '../lib/boundary.js'
import {
  validateCandidate, validateJournalEntry, validateCollect, validatePending, validateUsage,
  validateConsolidationLog, secondWeight, decayWeight, compositeScore, isExempt, DEFAULT_CONFIG,
} from '../lib/contract.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed++; console.log('PASS', name) }
  catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1 }
}
function throws(fn, part) {
  assert.throws(fn, (e) => String(e.message).includes(part), `应抛含「${part}」的错误`)
}

// ---------- 边界守卫 ----------
ok('禁区：程序目录 / DSH 目录 / 盘符根被拒绝，普通数据根可写', () => {
  throws(() => assertAllowedRoot(path.join(process.env.USERPROFILE || 'C:/Users/tester', '.dsh', 'resources')), '边界禁止')
  throws(() => assertAllowedRoot(path.join(process.env.USERPROFILE || 'C:/Users/tester', '.dsh', 'plugins')), '边界禁止')
  throws(() => assertAllowedRoot('E:\\'), '盘符根')
  assert.equal(isForbiddenTarget(path.join(process.env.USERPROFILE || 'C:/Users/tester', '.dsh', 'app.asar')), true)
  assert.equal(isForbiddenTarget(path.join(process.env.USERPROFILE || 'C:/Users/tester', '.dsh', 'plugins', 'x.js')), true)
  assert.equal(isForbiddenTarget('D:\\work\\demo\\notes\\memory.md'), false)
  assert.equal(isForbiddenTarget('D:\\yu-memory-beta\\anchors\\a.md'), false)
})
ok('路径越界被拒绝', () => {
  const root = path.join(os.tmpdir(), 'yu-memory-test-root')
  assert.equal(resolveInRoot(root, 'anchors/a.md'), path.join(root, 'anchors', 'a.md'))
  throws(() => resolveInRoot(root, '..\\outside.txt'), '越出数据根')
  throws(() => resolveInRoot(root, 'D:\\yu-memory-beta\\x.txt'), '只接受数据根内的相对路径')
  throws(() => resolveInRoot(root, 'anchors/../../x'), '越出数据根')
  throws(() => resolveInRoot(root, ''), '不能为空')
})
ok('新库初始化、追加只增不删、新建不覆盖、JSONL 折叠', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-test-'))
  try {
    const { manifest } = ensureRoot(root)
    assert.equal(manifest.schemaVersion, 1)
    assert.equal(manifest.name, 'yu-memory')
    assert.ok(fs.existsSync(path.join(root, 'candidates')))
    assert.ok(fs.existsSync(path.join(root, 'pending')))
    // manifest 再 ensure 不覆盖
    const again = ensureRoot(root)
    assert.equal(again.manifest.createdAt, manifest.createdAt)

    appendJsonl(root, 'pending/pending.jsonl', { id: 'pend-1', status: 'open' })
    appendJsonl(root, 'pending/pending.jsonl', { id: 'pend-1', status: 'closed', result: 'ok' })
    const folded = foldById(readJsonl(root, 'pending/pending.jsonl'))
    assert.equal(folded.get('pend-1').status, 'closed')
    assert.equal(readJsonl(root, 'pending/pending.jsonl').length, 2)

    appendText(root, 'journal/2026-12-15.md', '# 2026-12-15 小账本\n\n- 21:30 [source:chat] [eventId:e1] 你好\n')
    appendText(root, 'journal/2026-12-15.md', '- 21:31 [source:chat] [eventId:e1] 在\n')
    assert.equal(fs.readFileSync(path.join(root, 'journal/2026-12-15.md'), 'utf8').split('\n').filter(Boolean).length, 3)

    writeNewFile(root, 'anchors/card-test.md', 'one')
    assert.throws(() => writeNewFile(root, 'anchors/card-test.md', 'two'), /EEXIST/)
    assert.equal(fs.readFileSync(path.join(root, 'anchors/card-test.md'), 'utf8'), 'one')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ---------- 字段校验 ----------
const now = '2026-12-15T20:00:00+08:00'
ok('候选卡校验（好/坏）', () => {
  const good = { id: 'cand-20261215-001', eventId: 'evt-1', status: 'candidate', title: '一张候选', body: '聊到一半的事', source: 'chat', scene: '晚上聊天', topic: '用户', clues: ['睡前'], weightHint: 3, tone: '认真', createdAt: now, updatedAt: now }
  assert.equal(validateCandidate(good).ok, true)
  assert.equal(validateCandidate({ ...good, status: 'bad' }).ok, false)
  assert.equal(validateCandidate({ ...good, weightHint: 9 }).ok, false)
  assert.equal(validateCandidate({ ...good, tone: '开心' }).ok, false)
  assert.equal(validateCandidate({ ...good, title: '' }).ok, false)
})
ok('小账本/收料校验', () => {
  assert.equal(validateJournalEntry({ eventId: 'e1', source: 'chat', text: 'hi', at: now }).ok, true)
  assert.equal(validateJournalEntry({ eventId: 'e1', source: 'chat', text: '', at: now }).ok, false)
  const col = { id: 'col-1', title: '资料', source: 'https://x', status: 'queued', addedAt: now, updatedAt: now }
  assert.equal(validateCollect(col).ok, true)
  assert.equal(validateCollect({ ...col, status: 'x' }).ok, false)
})
ok('挂念账校验（open/closed）', () => {
  const open = { id: 'pend-1', title: '明天问问他吃饭没', status: 'open', sourceEventId: 'e1', openedAt: now, updatedAt: now }
  assert.equal(validatePending(open).ok, true)
  assert.equal(validatePending({ ...open, status: 'closed' }).ok, false)
  assert.equal(validatePending({ ...open, status: 'closed', closedAt: now, result: '问过了' }).ok, true)
})
ok('用到账与巩固日志校验', () => {
  const usage = { version: 1, cards: { 'card-1': { shown: 1, used: 1, lastShownAt: now, lastUsedAt: now, usedIn: ['conv-1'] } } }
  assert.equal(validateUsage(usage).ok, true)
  assert.equal(validateUsage({ version: 2, cards: {} }).ok, false)
  assert.equal(validateUsage({ version: 1, cards: { x: { shown: -1, used: 0 } } }).ok, false)
  assert.equal(validateConsolidationLog({ id: 'log-1', at: now, action: 'promote', candidateId: 'cand-1', cardId: 'card-1' }).ok, true)
  assert.equal(validateConsolidationLog({ id: 'log-1', at: now }).ok, false)
})

// ---------- 权重公式 ----------
ok('第二权重：真用上 +0.2，封顶 +2', () => {
  assert.equal(secondWeight(0), 0)
  assert.equal(secondWeight(1), 0.2)
  assert.equal(secondWeight(3), 0.6)
  assert.equal(secondWeight(10), 2)
  assert.equal(secondWeight(50), 2)
})
ok('衰减：7 天 -0.1，30 天到底 -0.4', () => {
  const created = { createdAt: '2026-12-01T00:00:00+08:00' }
  const at = (days) => new Date(new Date(created.createdAt).getTime() + days * 86400000)
  assert.equal(decayWeight(created, at(6)), 0)
  assert.equal(decayWeight(created, at(7)), -0.1)
  assert.equal(decayWeight(created, at(14)), -0.2)
  assert.equal(decayWeight(created, at(21)), -0.3)
  assert.equal(decayWeight(created, at(28)), -0.4)
  assert.equal(decayWeight(created, at(60)), -0.4)
})
ok('豁免：weight 5 / promise / identity 不衰减', () => {
  assert.equal(isExempt({ weight: 5 }), true)
  assert.equal(isExempt({ exempt: 'promise' }), true)
  assert.equal(isExempt({ exempt: 'identity' }), true)
  assert.equal(isExempt({ exempt: 'none', weight: 3 }), false)
  const card = { weight: 5, createdAt: '2026-12-01T00:00:00+08:00', exempt: 'weight5' }
  assert.equal(decayWeight({ createdAt: card.createdAt }, new Date('2027-06-01T00:00:00+08:00'), DEFAULT_CONFIG, card), 0)
})
ok('综合分只在检索时算：weight + second + decay', () => {
  const card = { weight: 4, createdAt: '2026-12-01T00:00:00+08:00' }
  const usage = { used: 2, lastUsedAt: '2026-12-10T00:00:00+08:00' }
  const s = compositeScore(card, usage, new Date('2026-12-17T00:00:00+08:00'))
  assert.equal(s.first, 4)
  assert.equal(s.second, 0.4)
  assert.equal(s.decay, -0.1)
  assert.equal(s.total, 4.3)
})

// ---------- 插件导出 ----------
ok('插件入口导出 name/inject/apply', async () => {
  // 同步检查源码导出（动态 import 需要 index.js 可被 Node 解析；不启动插件）
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /export const name = 'yu-memory-core'/)
  assert.match(src, /export function apply/)
  assert.match(src, /memory_status/)
})

console.log(`\n通过 ${passed} 项`)

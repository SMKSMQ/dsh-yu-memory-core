// Step 25 MODE-1 阶段1：双模式归属旁挂账本。
// 只写 modes/attribution.jsonl；卡片原文、权重、关联、索引一律不动；支持幂等、冲突拒绝、整批撤销、清空、指纹失效告警。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureRoot, writeNewFile } from '../lib/boundary.js'
import {
  MODE_LEDGER_PATH, assignModeClassifications, clearModeLedger, modeLedgerReport,
  readModeLedgerRows, revokeModeBatch,
} from '../lib/mode-ledger.js'

const log = (s) => console.log('  ✓ ' + s)
const roots = []
let passed = 0
function ok(name, fn) { fn(); passed += 1; log(name) }
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mode1-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
function addCard(root, kind, id, title, body, extra = '') {
  const rel = kind === 'knowledge' ? `knowledge/entries/${id}.md` : `anchors/${id}.md`
  const text = `---\nid: ${id}\ntitle: ${title}\nweight: 3\ntopic: 用户\n${extra}---\n\n${body}\n`
  writeNewFile(root, rel, text)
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
  for (const [k, v] of a) assert.equal(Buffer.compare(v, b.get(k)), 0, `卡文件内容被改：${k}`)
}
function sampleItems() {
  return [
    { id: 'card-p', bucket: 'P', draftNo: 1, draftConfidence: 'normal', draftReason: '陪伴日常', draftNote: '' },
    { id: 'card-w', bucket: 'work', draftNo: 2, draftConfidence: 'normal', draftReason: '工作方法', draftNote: '' },
    { id: 'card-s', bucket: 'S', draftNo: 3, draftConfidence: 'low', draftReason: '自我认知', draftNote: '边界卡' },
    { id: 'know-w', bucket: 'W', draftNo: 4, draftConfidence: 'normal', draftReason: '知识条目', draftNote: '' },
  ]
}
function seed(root) {
  addCard(root, 'anchor', 'card-p', '陪伴卡测试', '陪林晓说话。', 'tone: 笑\n')
  addCard(root, 'anchor', 'card-w', '工作卡测试', '先备份再改代码。')
  addCard(root, 'anchor', 'card-s', '共享卡测试', '我是小满。')
  addCard(root, 'knowledge', 'know-w', '知识卡测试', '写文件用 UTF-8。', 'section: 代码工程\n')
}
const OPTS = { batchId: 'test-batch-1', now: new Date('2027-01-01T11:00:00+08:00'), confirmedBy: '林晓', confirmationRef: 'm00648', requireAllCards: true }

try {
  ok('25.1 初次落账：三桶齐全、总账对得上、卡片字节不变', () => {
    const root = freshRoot('apply')
    seed(root)
    const before = cardBytes(root)
    const r = assignModeClassifications(root, sampleItems(), OPTS)
    assert.equal(r.appended, 4)
    assert.equal(r.skipped, 0)
    assert.deepEqual(r.totals, { cards: 4, assigned: 4, companion: 1, work: 2, shared: 1 })
    const rep = modeLedgerReport(root)
    assert.equal(rep.ledgerRows, 4)
    assert.deepEqual(rep.bucketCounts, { companion: 1, work: 2, shared: 1 })
    assert.deepEqual(rep.missing, [])
    assert.deepEqual(rep.unknown, [])
    assert.deepEqual(rep.stale, [])
    assert.deepEqual(rep.idsByBucket.companion, ['card-p'])
    assert.deepEqual(rep.idsByBucket.work, ['card-w', 'know-w'])
    assert.deepEqual(rep.idsByBucket.shared, ['card-s'])
    const rows = readModeLedgerRows(root)
    assert.equal(rows.length, 4)
    assert.ok(rows.every((x) => x.op === 'assign' && x.status === 'confirmed' && x.sourceSha256.length === 64 && x.revision === 1))
    assert.equal(rows[0].confirmationRef, 'm00648')
    assert.equal(rows[0].confirmedBy, '林晓')
    assert.equal(fs.existsSync(path.join(root, MODE_LEDGER_PATH)), true)
    sameBytes(before, cardBytes(root))
    assert.equal(fs.existsSync(path.join(root, 'usage/usage.json')), false, '不碰用到账')
    assert.equal(fs.existsSync(path.join(root, 'index/cues.json')), false, '不碰索引')
  })

  ok('25.2 幂等重放不重复落账；同卡不同桶拒绝覆盖', () => {
    const root = freshRoot('idem')
    seed(root)
    assignModeClassifications(root, sampleItems(), OPTS)
    const again = assignModeClassifications(root, sampleItems(), { ...OPTS, batchId: 'test-batch-2' })
    assert.equal(again.appended, 0)
    assert.equal(again.skipped, 4)
    assert.equal(modeLedgerReport(root).ledgerRows, 4)
    const conflict = sampleItems()
    conflict[0].bucket = 'work'
    assert.throws(() => assignModeClassifications(root, conflict, { ...OPTS, batchId: 'test-batch-3' }), (e) => e.code === 'ALREADY_ASSIGNED')
    assert.equal(modeLedgerReport(root).ledgerRows, 4, '冲突不写任何一行')
  })

  ok('25.3 要求全覆盖：漏卡/重复卡/未知桶/不存在卡都拒绝且不落账', () => {
    const root = freshRoot('validate')
    seed(root)
    assert.throws(() => assignModeClassifications(root, sampleItems().slice(0, 3), OPTS), (e) => e.code === 'COVERAGE_MISMATCH')
    assert.equal(fs.existsSync(path.join(root, MODE_LEDGER_PATH)), false)
    const dup = sampleItems(); dup[1].id = 'card-p'
    assert.throws(() => assignModeClassifications(root, dup, { ...OPTS, requireAllCards: false }), (e) => e.code === 'DUPLICATE_CARD')
    const bad = sampleItems(); bad[0].bucket = 'other'
    assert.throws(() => assignModeClassifications(root, bad, { ...OPTS, requireAllCards: false }), (e) => e.code === 'BAD_BUCKET')
    const missing = sampleItems(); missing[0].id = 'nope'
    assert.throws(() => assignModeClassifications(root, missing, { ...OPTS, requireAllCards: false }), (e) => e.code === 'CARD_NOT_FOUND')
  })

  ok('25.4 整批撤销/清空：生效归属归零、旧行保留、可再落账且版本递增', () => {
    const root = freshRoot('revoke')
    seed(root)
    const before = cardBytes(root)
    assignModeClassifications(root, sampleItems(), OPTS)
    const revoked = revokeModeBatch(root, 'test-batch-1', { now: new Date('2027-01-01T11:05:00+08:00'), reason: '测试撤销' })
    assert.equal(revoked.activeCount, 0)
    assert.deepEqual(revoked.bucketCounts, { companion: 0, work: 0, shared: 0 })
    assert.equal(revoked.ledgerRows, 5)
    assert.equal(revoked.missing.length, 4)
    assert.throws(() => revokeModeBatch(root, 'no-such-batch'), (e) => e.code === 'BATCH_NOT_FOUND')
    const again = assignModeClassifications(root, sampleItems(), { ...OPTS, batchId: 'test-batch-4' })
    assert.equal(again.appended, 4)
    assert.equal(modeLedgerReport(root).activeCount, 4)
    assert.ok(readModeLedgerRows(root).filter((r) => r.batchId === 'test-batch-4').every((r) => r.revision === 2))
    const cleared = clearModeLedger(root, { reason: '测试清空' })
    assert.equal(cleared.cleared, true)
    assert.equal(cleared.activeCount, 0)
    assert.equal(cleared.ledgerRows, 10)
    const third = assignModeClassifications(root, sampleItems(), { ...OPTS, batchId: 'test-batch-5' })
    assert.equal(third.appended, 4)
    assert.equal(modeLedgerReport(root).activeCount, 4)
    sameBytes(before, cardBytes(root))
  })

  ok('25.5 卡原文变更后报告 stale，不自动改账；坏账本明确报错', () => {
    const root = freshRoot('stale')
    seed(root)
    assignModeClassifications(root, sampleItems(), OPTS)
    const f = path.join(root, 'anchors/card-p.md')
    fs.appendFileSync(f, '\n补一句。\n', 'utf8')
    const rep = modeLedgerReport(root)
    assert.equal(rep.stale.length, 1)
    assert.equal(rep.stale[0].cardId, 'card-p')
    assert.notEqual(rep.stale[0].expected, rep.stale[0].actual)
    const rowsBefore = readModeLedgerRows(root)
    assert.equal(rowsBefore.length, 4)
    fs.appendFileSync(path.join(root, MODE_LEDGER_PATH), 'not-json\n', 'utf8')
    assert.throws(() => modeLedgerReport(root), (e) => e.code === 'LEDGER_CORRUPT')
  })

  ok('25.6 证据字段只引用来源，不复制卡片正文', () => {
    const root = freshRoot('privacy')
    seed(root)
    assignModeClassifications(root, sampleItems(), OPTS)
    const raw = fs.readFileSync(path.join(root, MODE_LEDGER_PATH), 'utf8')
    assert.equal(raw.includes('陪林晓说话'), false)
    assert.equal(raw.includes('先备份再改代码'), false)
    const rows = readModeLedgerRows(root)
    const expected = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'anchors/card-p.md'))).digest('hex')
    assert.equal(rows.find((x) => x.cardId === 'card-p').sourceSha256, expected)
  })

  console.log(`step25 ok: ${passed} 组`)
} finally {
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch {} }
}

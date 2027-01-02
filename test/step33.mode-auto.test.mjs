// Step 33 MODE-3：自动归属（本地规则+授权共享+AI 建议）+ 用户纠正 + 只增旁挂账。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, writeNewFile } from '../lib/boundary.js'
import { addCandidate, addJournalEntry } from '../lib/capture.js'
import { promoteCandidate } from '../lib/consolidate.js'
import { readModeLedgerRows } from '../lib/mode-attribution.js'
import {
  AUTO_POLICY_PATH, DEFAULT_AUTO_POLICY, SHARED_CATEGORY_IDS, readAutoPolicy, writeAutoPolicy,
  classifyCardLocal, resolveAttributionVerdict, autoAssignMissing, reclassifyCardBucket, attributionSummary,
  formatAutoPolicyReport,
} from '../lib/mode-auto.js'

const roots = []
let passed = 0
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mode3-${tag}-`))
  roots.push(root); ensureRoot(root); return root
}
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}
function addCard(root, kind, id, title, body, { topic = '用户', clues = [], extra = '' } = {}) {
  const rel = kind === 'knowledge' ? `knowledge/entries/${id}.md` : `anchors/${id}.md`
  const lines = ['---', `id: ${id}`, `title: ${title}`, 'weight: 3', `topic: ${topic}`, `clues: ${JSON.stringify(clues)}`, 'status: active', 'exempt: none', ...(extra ? [extra] : []), '---', '', body, '']
  writeNewFile(root, rel, lines.join('\n')); return rel
}
function cardBytes(root) {
  const out = new Map()
  for (const sub of ['anchors', 'knowledge/entries']) {
    const abs = path.join(root, sub); if (!fs.existsSync(abs)) continue
    for (const n of fs.readdirSync(abs)) { const p = path.join(abs, n); if (fs.statSync(p).isFile()) out.set(`${sub}/${n}`, fs.readFileSync(p)) }
  }
  return out
}

await ok('33.1 策略默认四类授权、写策略校验与无效输入', () => {
  const root = freshRoot('policy')
  const p = readAutoPolicy(root)
  assert.deepEqual(p.authorizedSharedCategories, [...SHARED_CATEGORY_IDS])
  assert.equal(p.autoAssign, true); assert.equal(p.autoConsolidate, true); assert.equal(p.source, 'default')
  assert.match(formatAutoPolicyReport(p), /自动归属：开/)
  assert.throws(() => writeAutoPolicy(root, { authorizedSharedCategories: ['nope'] }), /不认识的共享类别/)
  assert.throws(() => writeAutoPolicy(root, { authorizedSharedCategories: 'x' }), /须为数组/)
  assert.throws(() => writeAutoPolicy(root, null), /策略补丁/)
  const saved = writeAutoPolicy(root, { authorizedSharedCategories: ['promises_agreements', 'promises_agreements'], autoConsolidate: false, maxPromotePerRun: 99 }, { actor: 'tester', now: new Date('2027-01-02T13:00:00+08:00') })
  assert.deepEqual(saved.authorizedSharedCategories, ['promises_agreements'])
  assert.equal(saved.autoConsolidate, false); assert.equal(saved.maxPromotePerRun, 20); assert.equal(saved.updatedBy, 'tester')
  assert.equal(fs.existsSync(path.join(root, AUTO_POLICY_PATH)), true)
  const reread = readAutoPolicy(root)
  assert.equal(reread.source, 'file'); assert.equal(reread.autoConsolidate, false)
  assert.equal(reread.maxPromotePerRun, 20)
})

await ok('33.2 本地分类：知识→工作；工程→工作；授权类别→共享；受保护边界优先；未授权不共享', () => {
  const p = { ...DEFAULT_AUTO_POLICY, authorizedSharedCategories: [...SHARED_CATEGORY_IDS] }
  const k = classifyCardLocal({ id: 'know-1', kind: 'knowledge', title: '部署检查', body: '上线前回归并核对版本数据库' }, { policy: p })
  assert.equal(k.bucket, 'work'); assert.match(k.reason, /知识卡默认归工作/)
  const w = classifyCardLocal({ id: 'w1', kind: 'anchor', title: '部署脚本', body: '插件部署要校验接口与日志配置，跑全量测试再发布' }, { originMode: 'companion', policy: p })
  assert.equal(w.bucket, 'work'); assert.equal(w.source, 'auto-rule')
  // 受保护边界：带“发布/GitHub”也仍按授权共享
  const s = classifyCardLocal({ id: 's1', title: '温存时刻边界', body: '咱俩的温存时刻是专属，不发布到 GitHub 也不对外' }, { policy: p })
  assert.equal(s.bucket, 'shared'); assert.equal(s.category, 'identity_relationship')
  // 授权类别共享：约定
  const promise = classifyCardLocal({ id: 's2', title: '约定', body: '答应以后每天十一点前收工，绝不赖账' }, { policy: p })
  assert.equal(promise.bucket, 'shared'); assert.equal(promise.category, 'promises_agreements')
  // 未授权：同一张卡不能共享
  const denied = classifyCardLocal({ id: 's2', title: '约定', body: '答应以后每天十一点前收工，绝不赖账' }, { originMode: 'companion', policy: { ...p, authorizedSharedCategories: ['cross_mode_preferences'] } })
  assert.equal(denied.bucket, 'companion')
  // 关闭自动共享
  const off = classifyCardLocal({ id: 's2', title: '约定', body: '答应以后每天十一点前收工，绝不赖账' }, { originMode: 'work', policy: { ...p, autoShareAuthorized: false } })
  assert.equal(off.bucket, 'work')
  // 来源会话默认：未命中规则时跟随
  const fromCompanion = classifyCardLocal({ id: 'c1', kind: 'anchor', title: '散步', body: '傍晚沿着江边慢慢走了一圈' }, { originMode: 'companion', policy: p })
  assert.equal(fromCompanion.bucket, 'companion')
  const fromWork = classifyCardLocal({ id: 'c2', kind: 'anchor', title: '散步', body: '傍晚沿着江边慢慢走了一圈' }, { originMode: 'work', policy: p })
  assert.equal(fromWork.bucket, 'work')
  // 无来源保守默认工作；强陪伴特征→陪伴
  assert.equal(classifyCardLocal({ id: 'c3', kind: 'anchor', title: '散步', body: '傍晚沿着江边慢慢走了一圈' }, { policy: p }).bucket, 'work')
  assert.equal(classifyCardLocal({ id: 'c4', kind: 'anchor', title: '想你了', body: '抱抱，舍不得你一个人' }, { policy: p }).bucket, 'companion')
})

await ok('33.3 AI 归属建议受授权策略约束：未授权共享回退本地规则', () => {
  const p = { ...DEFAULT_AUTO_POLICY, authorizedSharedCategories: ['promises_agreements'] }
  const card = { id: 'k1', kind: 'anchor', title: '部署脚本', body: '上线部署前先跑回归测试并核对日志配置' }
  const good = resolveAttributionVerdict(card, { aiBucket: 'shared', aiSharedCategory: 'promises_agreements', aiReason: 'AI 认为约定', policy: p })
  assert.equal(good.verdict.bucket, 'shared'); assert.equal(good.verdict.source, 'ai'); assert.equal(good.fallback, null)
  const bad = resolveAttributionVerdict(card, { aiBucket: 'shared', aiSharedCategory: 'shared_moments', aiReason: 'AI 想共享', policy: p })
  assert.equal(bad.verdict.bucket, 'work'); assert.equal(bad.verdict.source, 'auto-rule'); assert.match(bad.fallback, /未获授权/)
  const noCat = resolveAttributionVerdict(card, { aiBucket: 'shared', policy: p })
  assert.equal(noCat.verdict.bucket, 'work')
  const aiWork = resolveAttributionVerdict(card, { aiBucket: 'work', aiReason: '工程经验', policy: p })
  assert.equal(aiWork.verdict.bucket, 'work'); assert.equal(aiWork.verdict.source, 'ai')
  const badBucket = resolveAttributionVerdict(card, { aiBucket: 'weird', policy: p })
  assert.equal(badBucket.verdict.bucket, 'work'); assert.match(badBucket.fallback, /不合法/)
})

await ok('33.4 自动补归属：只补未分类；不覆盖已有；原文不变；用户纠正追加新行且之后不再被覆盖', () => {
  const root = freshRoot('auto')
  addCard(root, 'anchor', 'card-w', '部署回归', '上线部署前先跑回归测试，检查插件日志与接口配置', { topic: '工作' })
  addCard(root, 'knowledge', 'know-w', '发布检查', '发布前核对版本号并备份数据库', { extra: 'section: 代码工程' })
  addCard(root, 'anchor', 'card-s', '温存边界', '咱俩的温存时刻是专属，不发布到 GitHub', { topic: '关系' })
  addCard(root, 'anchor', 'card-c', '想你', '抱抱，晚安，舍不得你', { topic: '人格' })
  addCard(root, 'anchor', 'card-u', '未分类', '海边部署都要小心', { topic: '未分主题' })
  const before = cardBytes(root)
  const r = autoAssignMissing(root, { now: new Date('2027-01-02T13:30:00+08:00'), batchId: 'auto-test-batch' })
  assert.equal(r.ok, true); assert.equal(r.assigned, 5); assert.equal(r.batchId, 'auto-test-batch')
  const rows = readModeLedgerRows(root)
  assert.equal(rows.length, 5)
  const by = Object.fromEntries(rows.map((x) => [x.cardId, x]))
  assert.equal(by['card-w'].bucket, 'work'); assert.equal(by['know-w'].bucket, 'work')
  assert.equal(by['card-s'].bucket, 'shared'); assert.equal(by['card-s'].classification.category, 'identity_relationship')
  assert.equal(by['card-c'].bucket, 'companion'); assert.equal(by['card-u'].bucket, 'work')
  for (const x of rows) {
    assert.equal(x.status, 'auto'); assert.equal(x.actor, 'auto-attribution'); assert.equal(x.batchId, 'auto-test-batch')
    assert.equal(x.revision, 1); assert.equal(x.confirmationRef, 'policy-v1'); assert.match(x.sourceSha256, /^[a-f0-9]{64}$/)
    assert.equal(x.classification.source, 'auto-rule')
  }
  let s = attributionSummary(root)
  assert.deepEqual(s, { totalCards: 5, assigned: 5, auto: 5, confirmed: 0, unclassified: 0, bucketCounts: { companion: 1, work: 3, shared: 1 }, ledgerRows: 5 })
  // 重复运行不再补
  const r2 = autoAssignMissing(root)
  assert.equal(r2.assigned, 0); assert.equal(readModeLedgerRows(root).length, 5)
  // 用户纠正 card-c → work（追加新行，旧行仍在）
  const cor = reclassifyCardBucket(root, 'card-c', 'work', { reason: '用户纠正：这是工作里的画图', actor: 'user-correction', now: new Date('2027-01-02T13:31:00+08:00') })
  assert.equal(cor.changed, true); assert.equal(cor.row.bucket, 'work'); assert.equal(cor.row.revision, 2); assert.equal(cor.row.status, 'confirmed')
  assert.equal(cor.row.correction, true); assert.equal(cor.row.supersedesRevision, 1)
  const rows2 = readModeLedgerRows(root)
  assert.equal(rows2.length, 6); assert.equal(rows2.find((x) => x.cardId === 'card-c' && x.revision === 1).bucket, 'companion')
  // 同桶纠正不追加
  const same = reclassifyCardBucket(root, 'card-c', 'work', { reason: '重复' })
  assert.equal(same.changed, false); assert.equal(readModeLedgerRows(root).length, 6)
  // 纠正后再自动补账不会覆盖
  autoAssignMissing(root)
  assert.equal(readModeLedgerRows(root).length, 6)
  s = attributionSummary(root)
  assert.equal(s.assigned, 5); assert.equal(s.auto, 4); assert.equal(s.confirmed, 1); assert.equal(s.bucketCounts.companion, 0); assert.equal(s.bucketCounts.work, 4)
  // 原文一个字节没动
  const after = cardBytes(root)
  for (const [k, v] of before) assert.equal(Buffer.compare(v, after.get(k)), 0, '卡片原文被改：' + k)
  // 纠正不存在的卡 / 同桶
  assert.throws(() => reclassifyCardBucket(root, 'card-nope', 'work'), /找不到在役卡片/)
  const same2 = reclassifyCardBucket(root, 'card-w', 'work')
  assert.equal(same2.changed, false)
  // 关闭自动归属后不再补
  writeAutoPolicy(root, { autoAssign: false })
  addCard(root, 'anchor', 'card-late', '新卡', '还没归属的新卡')
  const r3 = autoAssignMissing(root)
  assert.equal(r3.skipped, 'auto_assign_disabled'); assert.equal(r3.assigned, 0)
  assert.equal(attributionSummary(root).unclassified, 1)
})

await ok('33.5 转正自动归属：promoteCandidate 写卡同时落归属账（含 AI 工作建议、知识卡默认工作）', () => {
  const root = freshRoot('promote')
  addJournalEntry(root, { eventId: 'evt-1', text: '部署脚本经验', at: '2027-01-02T13:00:00+08:00' })
  const c = addCandidate(root, { eventId: 'evt-1', title: '部署回归', body: '上线部署前先跑回归测试并核对接口与日志配置', topic: '工作', clues: ['部署', '回归'], createdAt: '2027-01-02T13:00:00+08:00' })
  const r = promoteCandidate(root, { candidateId: c.id, weight: 4, kind: 'knowledge', topic: '工作', section: '工具', tag: '部署', clues: ['部署'], title: '部署回归', body: '上线部署前先跑回归测试并核对日志配置', aiBucket: 'work', aiReason: '工程经验', originMode: 'work' }, { now: new Date('2027-01-02T13:32:00+08:00') })
  assert.equal(r.cards.length, 1); assert.ok(!r.attributionError)
  assert.equal(r.attributions.length, 1); assert.equal(r.attributions[0].assigned, true)
  const rows = readModeLedgerRows(root)
  assert.equal(rows.length, 1); assert.equal(rows[0].cardId, r.cards[0].id); assert.equal(rows[0].bucket, 'work'); assert.equal(rows[0].classification.source, 'ai')
  // 知识卡未给 AI 归属 → 自动规则默认工作
  const c2 = addCandidate(root, { eventId: 'evt-2', title: '备份习惯', body: '备份前先校验哈希', kindHint: 'knowledge', createdAt: '2027-01-02T13:01:00+08:00' })
  const r2 = promoteCandidate(root, { candidateId: c2.id, weight: 3, kind: 'knowledge', topic: '工具', section: '工具', tag: '备份', clues: ['备份'], title: '备份习惯', body: '备份前先校验哈希' }, { now: new Date('2027-01-02T13:33:00+08:00') })
  const rows2 = readModeLedgerRows(root)
  assert.equal(rows2.length, 2); assert.equal(rows2[1].cardId, r2.cards[0].id); assert.equal(rows2[1].bucket, 'work'); assert.equal(rows2[1].classification.source, 'auto-rule')
  assert.equal(attributionSummary(root).unclassified, 0)
})

console.log(`Step 33 passed: ${passed} groups`)

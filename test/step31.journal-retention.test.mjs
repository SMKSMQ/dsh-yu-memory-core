// Step 31: 小账本留存窗口——默认保留最近 7 天（含今天），超期先初筛登记再清理原文；只动临时库。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, resolveInRoot } from '../lib/boundary.js'
import { DEFAULT_CONFIG, PATHS, normalizeConfig } from '../lib/contract.js'
import { addJournalEntry, listJournalDays, readJournal } from '../lib/capture.js'
import { addCandidate } from '../lib/capture.js'
import { initialReview, initialReviewForDay } from '../lib/consolidate.js'
import { previewJournalRetention, pruneExpiredJournal, JOURNAL_RETENTION_LOG } from '../lib/journal-retention.js'
import { runAutoMaintenance } from '../lib/routine.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}
function fresh(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-retention31-${tag}-`))
  ensureRoot(root)
  return root
}
function addJ(root, eventId, at, text = '小账本原文-' + eventId) {
  return addJournalEntry(root, { eventId, source: 'chat', text, at })
}
const NOW = new Date('2027-01-10T12:00:00+08:00')

await ok('31.1 默认保留 7 天（含今天）：预览窗口、保留边界、超期清理、保底初筛与只增清理账', async () => {
  const root = fresh('window')
  addCandidate(root, { id: 'cand-old', eventId: 'e-old', title: '旧候选', body: '旧候选正文', createdAt: '2026-12-15T09:00:00+08:00' })
  addJ(root, 'j-old', '2026-12-15T09:00:00+08:00')
  addJ(root, 'j-edge-old', '2027-01-03T09:00:00+08:00')
  initialReview(root, { day: '2027-01-03', now: NOW })
  addJ(root, 'j-boundary', '2027-01-04T09:00:00+08:00')
  addJ(root, 'j-today', '2027-01-10T09:00:00+08:00')

  const pre = previewJournalRetention(root, { now: NOW })
  assert.equal(pre.cutoffDay, '2027-01-04')
  assert.deepEqual(pre.expired, ['2026-12-15', '2027-01-03'])
  assert.deepEqual(pre.keepDays, ['2027-01-04', '2027-01-10'])
  assert.equal(pre.totalDays, 4)

  const res = pruneExpiredJournal(root, { now: NOW, retainDays: 7 })
  assert.deepEqual(res.removed, ['2026-12-15', '2027-01-03'])
  assert.equal(res.errors.length, 0)
  assert.deepEqual(listJournalDays(root), ['2027-01-04', '2027-01-10'])
  assert.equal(fs.existsSync(resolveInRoot(root, `${PATHS.journalDir}/2026-12-15.md`)), false)
  assert.equal(fs.existsSync(resolveInRoot(root, `${PATHS.journalDir}/2027-01-03.md`)), false)
  assert.equal(readJournal(root, '2027-01-04') !== null, true)
  assert.equal(readJournal(root, '2027-01-10') !== null, true)

  const logRel = resolveInRoot(root, JOURNAL_RETENTION_LOG)
  const lines = fs.readFileSync(logRel, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x))
  assert.equal(lines.length, 2)
  const oldRec = lines.find((x) => x.removedDay === '2026-12-15')
  assert.equal(oldRec.screenedNow, true)
  assert.equal(oldRec.reviewAction, 'auto-fill')
  assert.deepEqual(oldRec.nominations, ['cand-old'])
  assert.equal(oldRec.retainDays, 7)
  assert.equal(oldRec.cutoffDay, '2027-01-04')
  const edgeRec = lines.find((x) => x.removedDay === '2027-01-03')
  assert.equal(edgeRec.screenedNow, false)
  assert.equal(edgeRec.reviewAction, 'auto-fill')
  assert.equal(!!initialReviewForDay(root, '2026-12-15'), true)

  // 候选与初筛记录都还在；重复清理幂等，不再追加清理账。
  assert.equal(fs.existsSync(resolveInRoot(root, `${PATHS.candidatesDir}/2026-12-15.jsonl`)), true)
  assert.equal(!!initialReviewForDay(root, '2026-12-15'), true)
  const again = pruneExpiredJournal(root, { now: NOW, retainDays: 7 })
  assert.deepEqual(again.removed, [])
  assert.equal(fs.readFileSync(logRel, 'utf8').trim().split(/\r?\n/).filter(Boolean).length, 2)

  // 配置可收紧到 1 天：只留今天。
  const tight = pruneExpiredJournal(root, { now: NOW, retainDays: 1 })
  assert.deepEqual(tight.removed, ['2027-01-04'])
  assert.deepEqual(listJournalDays(root), ['2027-01-10'])
})

await ok('31.2 dryRun 只预览不删文件、不写初筛或清理账；保留天数配置范围合法', async () => {
  const root = fresh('dry')
  addJ(root, 'j-old2', '2026-12-20T09:00:00+08:00')
  addJ(root, 'j-now2', '2027-01-10T09:00:00+08:00')
  const pre = previewJournalRetention(root, { now: NOW, retainDays: 7 })
  assert.deepEqual(pre.expired, ['2026-12-20'])
  const dry = pruneExpiredJournal(root, { now: NOW, retainDays: 7, dryRun: true })
  assert.deepEqual(dry.removed, [])
  assert.equal(dry.plans.length, 1)
  assert.equal(dry.plans[0].screenedNow, false)
  assert.equal(fs.existsSync(resolveInRoot(root, `${PATHS.journalDir}/2026-12-20.md`)), true)
  assert.equal(fs.existsSync(resolveInRoot(root, JOURNAL_RETENTION_LOG)), false)
  assert.equal(!!initialReviewForDay(root, '2026-12-20'), false)

  assert.equal(DEFAULT_CONFIG.journalRetainDays, 7)
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x', journalRetainDays: 0 }).journalRetainDays, 1)
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x', journalRetainDays: 999 }).journalRetainDays, 365)
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x', journalRetainDays: 14 }).journalRetainDays, 14)
  assert.throws(() => normalizeConfig({ root: 'D:\\tmp-x', journalRetainDays: 'abc' }), /journalRetainDays/)
  assert.equal(normalizeConfig({ root: 'D:\\tmp-x' }).journalRetainDays, 7)
})

await ok('31.3 自动维护接入：runAutoMaintenance 自动清理超期小账本并在 actions 里报告留存动作', async () => {
  const root = fresh('auto')
  addJ(root, 'j-auto-old', '2026-12-15T09:00:00+08:00')
  addJ(root, 'j-auto-mid', '2026-11-30T09:00:00+08:00')
  addJ(root, 'j-auto-new', '2027-01-10T09:00:00+08:00')
  const cfg = normalizeConfig({ ...DEFAULT_CONFIG, root, autoOrganize: true, eveningHour: 23, journalRetainDays: 7, recallEngine: 'keyword' })
  const r = runAutoMaintenance(root, cfg, { now: NOW })
  assert.equal(r.skipped, false)
  const act = r.actions.find((a) => a.type === 'journal-retention')
  assert.ok(act, '应有 journal-retention 动作')
  assert.equal(act.removed, 2)
  assert.deepEqual(act.removedDays, ['2026-11-30', '2026-12-15'])
  assert.equal(act.screenedNow, 2)
  assert.equal(act.cutoffDay, '2027-01-04')
  assert.equal(act.retainDays, 7)
  assert.deepEqual(listJournalDays(root), ['2027-01-10'])
  // 第二次运行不重复清理，也不报错。
  const r2 = runAutoMaintenance(root, cfg, { now: NOW })
  assert.equal(r2.actions.some((a) => a.type === 'journal-retention'), false)
  // 关闭自动整理时不清理。
  const root2 = fresh('auto-off')
  addJ(root2, 'j-off-old', '2026-12-15T09:00:00+08:00')
  const cfgOff = normalizeConfig({ ...DEFAULT_CONFIG, root: root2, autoOrganize: false, journalRetainDays: 7 })
  const r3 = runAutoMaintenance(root2, cfgOff, { now: NOW })
  assert.equal(r3.skipped, true)
  assert.deepEqual(listJournalDays(root2), ['2026-12-15'])
})

console.log(`\nstep31 tests: ${passed} passed`)

// Step 30：挂念账 / 小账本双文风版本账本（只操作临时库）。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot, writeNewFile } from '../lib/boundary.js'
import { DEFAULT_CONFIG, PATHS } from '../lib/contract.js'
import { addPending, closePending } from '../lib/pending.js'
import { addJournalEntry, readJournal } from '../lib/capture.js'
import {
  NOTE_STYLE_LEDGER_PATH, parseJournalBullets, resolveNoteStyle, stageNoteStyle,
  setNoteStyleStatus, noteStyleReport,
} from '../lib/note-style.js'
import { readPending } from '../lib/studio.js'
import { createMemoryService } from '../lib/webapi.js'
import { recall } from '../lib/retrieve.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}
function fresh(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-note30-${tag}-`))
  ensureRoot(root)
  const now = new Date('2027-01-01T12:00:00+08:00')
  const cfg = { ...DEFAULT_CONFIG, root, recallEngine: 'keyword' }
  const svc = createMemoryService({ baseCfg: cfg, getCfg: () => cfg, setCfg: () => {}, clock: () => now })
  const open = addPending(root, {
    id: 'pend-open', title: '原挂念标题', body: '原挂念说明', clues: ['挂念线索'], sourceEventId: 'evt-open',
  }, { now })
  addPending(root, { id: 'pend-closed', title: '待了结挂念', sourceEventId: 'evt-closed' }, { now })
  closePending(root, { id: 'pend-closed', result: '原挂念结果', remember: false }, { now })
  addJournalEntry(root, {
    eventId: 'evt-j1', source: 'chat', mode: 'companion', text: '原账本句子一', at: '2027-01-01T09:30:00',
  })
  addJournalEntry(root, {
    eventId: 'evt-j2', source: 'chat', text: '原账本句子二', at: '2027-01-01T10:00:00',
  })
  const day = '2027-01-01'
  return { root, now, cfg, svc, openId: open.id, closedId: 'pend-closed', day }
}
function hashFile(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
function pendingBy(list, id) { return list.find((p) => p.id === id) }

await ok('30.1 挂念标题/正文/结果的双文风状态机：草稿不生效、批准后按模式取用、可撤回、原文文件不动', async () => {
  const { root, now, svc, openId, closedId } = fresh('pending')
  const rawFile = path.join(root, PATHS.pending)
  const rawHash = hashFile(rawFile)
  const beforeC = readPending(root, now, { mode: 'companion' })
  assert.equal(pendingBy(beforeC.open, openId).title, '原挂念标题')
  assert.equal(pendingBy(beforeC.open, openId).rawTitle, '原挂念标题')
  assert.equal(pendingBy(beforeC.open, openId).style.anyApplied, false)

  const d1 = stageNoteStyle(root, { targetId: `pending:${openId}:title`, mode: 'companion', text: '陪伴版挂念标题', now })
  assert.equal(d1.row.styleVersion, 1)
  const afterDraft = svc.pending({ mode: 'companion' })
  const draftItem = pendingBy(afterDraft.open, openId)
  assert.equal(draftItem.title, '原挂念标题')
  assert.equal(draftItem.style.hasDraft, true)
  assert.equal(draftItem.style.anyApplied, false)
  const draftResolved = resolveNoteStyle(root, `pending:${openId}:title`, '原挂念标题', 'companion')
  assert.equal(draftResolved.applied, false)
  assert.equal(draftResolved.pendingDraft.status, 'draft')

  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'companion', status: 'applied', expectStyleVersion: 1, now })
  const comp = pendingBy(svc.pending({ mode: 'companion' }).open, openId)
  assert.equal(comp.title, '陪伴版挂念标题')
  assert.equal(comp.rawTitle, '原挂念标题')
  assert.equal(comp.style.anyApplied, true)
  assert.equal(pendingBy(svc.pending({ mode: 'work' }).open, openId).title, '原挂念标题')

  stageNoteStyle(root, { targetId: `pending:${openId}:title`, mode: 'work', text: '工作版挂念标题', now })
  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'work', status: 'applied', now })
  assert.equal(pendingBy(svc.pending({ mode: 'work' }).open, openId).title, '工作版挂念标题')
  assert.equal(pendingBy(svc.pending({ mode: 'companion' }).open, openId).title, '陪伴版挂念标题')

  // 登记新草稿不能顶掉旧生效稿；批准后才升级
  stageNoteStyle(root, { targetId: `pending:${openId}:title`, mode: 'companion', text: '陪伴版挂念标题二', now })
  const stillV1 = pendingBy(svc.pending({ mode: 'companion' }).open, openId)
  assert.equal(stillV1.title, '陪伴版挂念标题')
  assert.equal(stillV1.style.hasDraft, true)
  assert.equal(resolveNoteStyle(root, `pending:${openId}:title`, '原挂念标题', 'companion').styleVersion, 1)
  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'companion', status: 'applied', expectStyleVersion: 2, now })
  assert.equal(pendingBy(svc.pending({ mode: 'companion' }).open, openId).title, '陪伴版挂念标题二')

  // 撤回最新稿后回退原文
  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'companion', status: 'revoked', now })
  const revokedItem = pendingBy(svc.pending({ mode: 'companion' }).open, openId)
  assert.equal(revokedItem.title, '原挂念标题')
  assert.equal(revokedItem.style.anyApplied, false)

  // 正文与了结结果分别按字段生效
  stageNoteStyle(root, { targetId: `pending:${openId}:body`, mode: 'companion', text: '陪伴版挂念说明', now })
  setNoteStyleStatus(root, { targetId: `pending:${openId}:body`, mode: 'companion', status: 'applied', now })
  assert.equal(pendingBy(svc.pending({ mode: 'companion' }).open, openId).body, '陪伴版挂念说明')
  stageNoteStyle(root, { targetId: `pending:${closedId}:result`, mode: 'work', text: '工作版挂念结果', now })
  setNoteStyleStatus(root, { targetId: `pending:${closedId}:result`, mode: 'work', status: 'applied', now })
  const closedWork = pendingBy(svc.pending({ mode: 'work' }).closed, closedId)
  assert.equal(closedWork.result, '工作版挂念结果')
  assert.equal(closedWork.rawResult, '原挂念结果')
  assert.equal(pendingBy(svc.pending({ mode: 'companion' }).closed, closedId).result, '原挂念结果')
  assert.equal(hashFile(rawFile), rawHash, '原文挂念账一个字节都不能变')
})

await ok('30.2 小账本逐条双文风：序号定位、前缀保留、陪伴/工作互不影响、原文 markdown 不动', async () => {
  const { root, now, svc, day } = fresh('journal')
  const file = path.join(root, 'journal', `${day}.md`)
  const raw = readJournal(root, day)
  const rawHash = hashFile(file)
  const entries = parseJournalBullets(raw)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].body, '原账本句子一')
  assert.ok(entries[0].prefix.startsWith('09:30 '))
  const before = svc.journal({ mode: 'companion', limit: 2 })
  const d0 = before.days.find((d) => d.day === day)
  assert.equal(d0.entries[0].text, '原账本句子一')
  assert.equal(d0.entries[0].style.applied, false)

  stageNoteStyle(root, { targetId: `journal:${day}:1`, mode: 'companion', text: '陪伴版账本句子一', now })
  assert.equal(svc.journal({ mode: 'companion', limit: 2 }).days.find((d) => d.day === day).entries[0].text, '原账本句子一')
  setNoteStyleStatus(root, { targetId: `journal:${day}:1`, mode: 'companion', status: 'applied', now })
  const comp = svc.journal({ mode: 'companion', limit: 2 }).days.find((d) => d.day === day)
  assert.equal(comp.entries[0].text, '陪伴版账本句子一')
  assert.equal(comp.entries[0].prefix, entries[0].prefix)
  assert.equal(comp.entries[1].text, '原账本句子二')
  assert.equal(comp.entries[0].style.applied, true)
  assert.equal(svc.journal({ mode: 'work', limit: 2 }).days.find((d) => d.day === day).entries[0].text, '原账本句子一')

  stageNoteStyle(root, { targetId: `journal:${day}:1`, mode: 'work', text: '工作版账本句子一', now })
  setNoteStyleStatus(root, { targetId: `journal:${day}:1`, mode: 'work', status: 'applied', now })
  const work = svc.journal({ mode: 'work', limit: 2 }).days.find((d) => d.day === day)
  assert.equal(work.entries[0].text, '工作版账本句子一')
  assert.equal(svc.journal({ mode: 'companion', limit: 2 }).days.find((d) => d.day === day).entries[0].text, '陪伴版账本句子一')
  assert.equal(readJournal(root, day), raw)
  assert.equal(hashFile(file), rawHash, '原文小账本一个字节都不能变')
  assert.throws(() => stageNoteStyle(root, { targetId: `journal:${day}:1`, mode: 'companion', text: '多行\n不允许', now }), /保持单行/)
  assert.throws(() => stageNoteStyle(root, { targetId: `pending:${'pend-open'}:title`, mode: 'work', text: '   ', now }), /不能为空/)
})

await ok('30.3 原文变化/账本损坏：stale 或 styleWarning 时回退原文，不假装已改写', async () => {
  const { root, now, svc, openId, day } = fresh('fallback')
  stageNoteStyle(root, { targetId: `pending:${openId}:title`, mode: 'companion', text: '陪伴版标题', now })
  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'companion', status: 'applied', now })
  const stale = resolveNoteStyle(root, `pending:${openId}:title`, '原挂念标题（改过）', 'companion')
  assert.equal(stale.status, 'stale')
  assert.equal(stale.applied, false)
  assert.equal(stale.text, '原挂念标题（改过）')
  const rawBefore = readJournal(root, day)
  writeNewFile(root, 'modes/corrupt-note-ledger.jsonl', '{坏掉的 json}\n')
  fs.copyFileSync(path.join(root, 'modes/corrupt-note-ledger.jsonl'), path.join(root, ...NOTE_STYLE_LEDGER_PATH.split('/')))
  const p = readPending(root, now, { mode: 'companion' })
  assert.ok(p.styleWarning && p.styleWarning.includes('原文兜底'))
  assert.equal(pendingBy(p.open, openId).title, '原挂念标题')
  const j = svc.journal({ mode: 'companion', limit: 2 })
  assert.ok(j.styleWarning && j.styleWarning.includes('原文兜底'))
  assert.ok(j.days.find((d) => d.day === day).markdown.includes('原账本句子一'))
  assert.equal(readJournal(root, day), rawBefore)
})

await ok('30.4 召回挂念与开台提醒读取当前模式文风：陪伴取陪伴稿、工作取工作稿', async () => {
  const { root, now, cfg, openId } = fresh('recall')
  stageNoteStyle(root, { targetId: `pending:${openId}:title`, mode: 'companion', text: '陪伴版召回标题', now })
  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'companion', status: 'applied', now })
  stageNoteStyle(root, { targetId: `pending:${openId}:title`, mode: 'work', text: '工作版召回标题', now })
  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'work', status: 'applied', now })
  const rc = recall(root, { text: '挂念线索', mode: 'companion', cfg, now })
  const rw = recall(root, { text: '挂念线索', mode: 'work', cfg, now })
  assert.equal(pendingBy(rc.pendingOpen, openId).title, '陪伴版召回标题')
  assert.equal(pendingBy(rw.pendingOpen, openId).title, '工作版召回标题')
})

await ok('30.5 版本账本只增不改：无模式接口保持原文，诊断能数清 draft/applied/revoked', async () => {
  const { root, now, svc, openId } = fresh('compat')
  assert.equal(svc.pending().open.find((p) => p.id === openId).title, '原挂念标题')
  assert.equal(svc.journal({ limit: 2 }).days.find((d) => d.day === '2027-01-01').markdown.includes('原账本句子一'), true)
  stageNoteStyle(root, { targetId: `pending:${openId}:title`, mode: 'companion', text: '陪伴版', now })
  setNoteStyleStatus(root, { targetId: `pending:${openId}:title`, mode: 'companion', status: 'applied', now })
  stageNoteStyle(root, { targetId: `pending:${openId}:body`, mode: 'work', text: '工作版说明', now })
  const rep = noteStyleReport(root)
  assert.equal(rep.rows, 3)
  assert.equal(rep.counts.applied, 1)
  assert.equal(rep.counts.draft, 1)
  assert.equal(svc.noteStyles().counts.draft, 1)
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(client.includes("useResource('/pending?mode='"))
  assert.ok(client.includes("useResource('/journal?limit=5&mode='"))
})

console.log(`\nstep30 tests: ${passed} passed`)

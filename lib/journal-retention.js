// 小账本留存：只保留最近 N 天（含今天），超期日期先完成初筛登记，再清理原文。
// 只动 journal/YYYY-MM-DD.md 与 logs/journal-retention.jsonl；不碰候选、长期卡、挂念或小账本文风账本。

import fs from 'node:fs'
import path from 'node:path'
import { PATHS, dayStamp } from './contract.js'
import { appendJsonl, resolveInRoot } from './boundary.js'
import { initialReview, initialReviewForDay } from './consolidate.js'
import { listJournalDays } from './capture.js'

export const JOURNAL_RETENTION_LOG = 'logs/journal-retention.jsonl'

function clampRetainDays(value) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return 7
  return Math.max(1, Math.min(365, n))
}

function cutoffDayStamp(now, retainDays) {
  const today = dayStamp(now)
  const [y, m, d] = today.split('-').map(Number)
  const cut = new Date(y, m - 1, d, 12, 0, 0)
  cut.setDate(cut.getDate() - (retainDays - 1))
  return dayStamp(cut)
}

function idList(value) {
  return Array.isArray(value) ? value.map((x) => (typeof x === 'string' ? x : x && x.id)).filter(Boolean) : []
}

// 列出当前会被清理的日期和保留窗口，只读不写。
export function previewJournalRetention(root, { now = new Date(), retainDays = 7 } = {}) {
  const days = listJournalDays(root)
  const keep = clampRetainDays(retainDays)
  const cutoffDay = cutoffDayStamp(now, keep)
  const expired = days.filter((day) => day < cutoffDay)
  return { at: now.toISOString(), retainDays: keep, cutoffDay, totalDays: days.length, keepDays: days.filter((d) => d >= cutoffDay), expired }
}

// 清理超过保留窗口的小账本日期文件。autoOrganize 开启时由 runAutoMaintenance 自动调用。
export function pruneExpiredJournal(root, { now = new Date(), retainDays = 7, dryRun = false } = {}) {
  const preview = previewJournalRetention(root, { now, retainDays })
  const { cutoffDay, retainDays: keep, expired } = preview
  const removed = []
  const plans = []
  const errors = []

  for (const day of expired) {
    const rel = `${PATHS.journalDir}/${day}.md`
    try {
      // 先确保这一天走过初筛登记（初筛只提名已有候选，不会从流水自动造卡/转正）。
      if (dryRun) {
        plans.push({ day, rel, reviewExists: !!initialReviewForDay(root, day), screenedNow: false })
        continue
      }
      let review = initialReviewForDay(root, day)
      let screenedNow = false
      let nominations = []
      let carriedOver = []
      if (!review) {
        const r = initialReview(root, { day, now })
        review = r.log
        screenedNow = true
        nominations = idList(r.nominations)
        carriedOver = idList(r.carriedOver)
      } else {
        nominations = idList(review.nominations)
        carriedOver = idList(review.carriedOver)
      }
      const abs = resolveInRoot(root, rel)
      const bytes = fs.existsSync(abs) ? fs.statSync(abs).size : 0
      if (fs.existsSync(abs)) fs.unlinkSync(abs)
      const rec = {
        at: now.toISOString(),
        action: 'retention-prune',
        removedDay: day,
        rel,
        bytes,
        retainDays: keep,
        cutoffDay,
        reviewAction: review && review.action ? review.action : null,
        screenedNow,
        nominations,
        nominationsCount: nominations.length,
        carriedOverCount: carriedOver.length,
      }
      appendJsonl(root, JOURNAL_RETENTION_LOG, rec)
      removed.push(day)
      plans.push(rec)
    } catch (e) {
      errors.push({ day, error: e.message })
    }
  }
  return { ...preview, dryRun: !!dryRun, removed, plans, errors, log: JOURNAL_RETENTION_LOG, dir: path.dirname(resolveInRoot(root, `${PATHS.journalDir}/x.md`)) }
}

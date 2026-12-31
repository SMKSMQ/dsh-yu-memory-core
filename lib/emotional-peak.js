// MEM-2 情感峰值轻标记（v0.34）：
// 只在复核候选时，给候选卡加一个「有/无」的情感峰值标记和一句为何要紧。
// 只追加候选快照，不改原文、权重、到期、转正结果或召回行为；也不做情绪打分/状态机。

import { appendJsonl } from './boundary.js'
import { validateCandidate } from './contract.js'
import { toLocalIso } from './capture.js'
import { findCandidate } from './consolidate.js'

export const MAX_PEAK_WHY_CHARS = 120

export function isEmotionalPeak(rec) {
  return !!rec && rec.emotionalPeak === true
}

export function formatEmotionalPeak(rec) {
  if (!isEmotionalPeak(rec)) return ''
  return `★情感峰值｜为何要紧：${String(rec.peakWhy || '').trim()}`
}

// 复核清单里峰值卡排在前面；同一组内保持原来的 createdAt 升序。
export function peakFirstSort(a, b) {
  return (Number(isEmotionalPeak(b)) - Number(isEmotionalPeak(a)))
    || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
}

export function markEmotionalPeak(root, input = {}, { now = new Date() } = {}) {
  const candidateId = String(input.candidateId || '').trim()
  if (!candidateId) throw new Error('candidateId 必填')
  const found = findCandidate(root, candidateId)
  if (!found) throw new Error(`找不到候选：${candidateId}`)
  const cand = found.record
  if (cand.status !== 'candidate') {
    throw new Error(`候选 ${candidateId} 当前状态是 ${cand.status}，只有 candidate 才能在复核时标情感峰值`)
  }
  const mark = input.emotionalPeak !== false
  const why = String(input.peakWhy ?? '').replace(/\s+/g, ' ').trim()
  if (why.length > MAX_PEAK_WHY_CHARS) throw new Error(`peakWhy 最多 ${MAX_PEAK_WHY_CHARS} 字`)
  if (mark && !why) throw new Error('标为情感峰值时 peakWhy 必填：写一句为何要紧')
  const prevMark = isEmotionalPeak(cand)
  const prevWhy = String(cand.peakWhy || '')
  if (prevMark === mark && (!mark || prevWhy === why)) {
    return { candidateId, candidate: cand, changed: false }
  }
  const at = toLocalIso(now)
  const updated = { ...cand, emotionalPeak: mark, updatedAt: at, peakMarkedAt: at }
  if (mark) updated.peakWhy = why
  else delete updated.peakWhy
  const v = validateCandidate(updated)
  if (!v.ok) throw new Error('候选卡快照字段不合法：' + v.errors.join('；'))
  appendJsonl(root, found.file, updated)
  return { candidateId, candidate: updated, changed: true }
}

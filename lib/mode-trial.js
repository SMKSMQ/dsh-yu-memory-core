// 阶段5：双模式试用的只读观察面板（不自动判对错，只把观察到的线索摊开给用户和助手一起复看）。
// 观察三件事：① 陪伴模式召回里有没有不该出现的工作卡（按归属账本核对注入清单）；
// ② 陪伴模式助手正文里有没有“突然甩论据”的苗头（列点/小标题/论文式连接词，只提示人复查，不自动判失败）；
// ③ 两种模式的正文量、召回量、用到量、证据影子放行/拒答量，作为召回质量对比的底数。
// 只读账本，不写数据根。

import { collectModeCorpus } from './mode-corpus.js'
import { readModeLedgerRows, foldModeLedger } from './mode-attribution.js'

export const MODE_TRIAL_VERSION = 1

/**
 * 提醒式扫描：返回命中的“像列点/小标题/论文式连接词”提示。
 * 这些特征本身不是错——只是陪伴模式里出现时值得人复查是不是“突然甩论据”。
 */
export function detectArgumentShift(text) {
  const t = typeof text === 'string' ? text : ''
  if (!t.trim()) return []
  const reasons = []
  const lines = t.split(/\r?\n/)
  const listLines = lines.filter((l) => /^\s*(?:[-*•·]\s+|\d+[.、)）]\s*|[①-⑩]\s*|[一二三四五六七八九十]+[、.)）]\s*)/.test(l))
  if (listLines.length >= 2) reasons.push(`列点/编号行 ${listLines.length} 行`)
  if (lines.some((l) => /^\s*#{1,4}\s+\S/.test(l) || /^\s*\*\*[^*]{1,30}\*\*\s*$/.test(l))) reasons.push('小标题样式')
  const connectives = ['综上所述', '由此可见', '一方面', '另一方面', '首先', '其次', '最后', '需要指出的是', '值得注意的是', '具体而言', '原因如下', '建议如下', '结论如下', '分三点', '从三个', '其一', '其二', '第一，', '第二，']
  const hit = connectives.filter((w) => t.includes(w))
  if (hit.length >= 2) reasons.push(`论文式连接词：${hit.slice(0, 5).join('、')}`)
  return reasons
}

function timeMs(at) {
  const n = Date.parse(at)
  return Number.isFinite(n) ? n : null
}

function emptyModeStats() {
  return {
    turns: 0,
    userChars: 0,
    assistantChars: 0,
    recalls: 0,
    injectedCards: 0,
    uses: 0,
    useStatus: {},
    evidence: 0,
    answerable: 0,
    withheld: 0,
  }
}

function tally(obj, key) { obj[key] = (obj[key] || 0) + 1 }

/**
 * 汇总双模式试用观察。
 * @param {string} root 记忆库数据根
 * @param {{since?: string|Date|null, now?: Date, modes?: string[]}} opts since 可为 ISO 字符串/Date；只统计 at >= since 的行
 */
export function buildModeTrialReview(root, { since = null, now = new Date(), modes = ['companion', 'work'] } = {}) {
  const sinceMs = since === null || since === undefined ? null : timeMs(since)
  const modeList = modes.filter((m) => m === 'companion' || m === 'work')
  const corpus = collectModeCorpus(root, { modes: modeList })
  const inWindow = (r) => {
    if (sinceMs === null) return true
    const ms = timeMs(r.at)
    if (ms === null) return true // 时间读不出的行宁可留在窗口里，不悄悄丢
    return ms >= sinceMs
  }
  const stats = {}
  const byDay = {}
  for (const m of modeList) { stats[m] = emptyModeStats(); byDay[m] = {} }
  const addDay = (mode, at) => {
    const day = typeof at === 'string' ? at.slice(0, 10) : 'unknown'
    const d = (byDay[mode][day] ||= { turns: 0, recalls: 0, uses: 0, evidence: 0 })
    return d
  }
  const companionRecallRows = []
  const companionTurnRows = []
  for (const r of corpus.rows) {
    if (!stats[r.mode] || !inWindow(r)) continue
    if (r.type === 'turn') {
      stats[r.mode].turns++
      stats[r.mode].userChars += String(r.userText || '').length
      stats[r.mode].assistantChars += String(r.assistantText || '').length
      addDay(r.mode, r.at).turns++
      if (r.mode === 'companion') companionTurnRows.push(r)
    } else if (r.type === 'recall') {
      stats[r.mode].recalls++
      stats[r.mode].injectedCards += Array.isArray(r.injected) ? r.injected.length : 0
      addDay(r.mode, r.at).recalls++
      if (r.mode === 'companion') companionRecallRows.push(r)
    } else if (r.type === 'use') {
      stats[r.mode].uses++
      tally(stats[r.mode].useStatus, r.status || 'unknown')
      addDay(r.mode, r.at).uses++
    } else if (r.type === 'evidence_shadow') {
      stats[r.mode].evidence++
      if (r.answerable) stats[r.mode].answerable++
      if (r.wouldWithhold) stats[r.mode].withheld++
      addDay(r.mode, r.at).evidence++
    }
  }

  // 工作卡泄漏嫌疑：陪伴模式的 recall 注入清单里出现 work 或 unclassified 桶的卡。
  // 归属账本读坏时不冒充“0 泄漏”，把错误如实写进 leak.error。
  const leak = {
    checkedRecalls: 0,
    checkedCards: 0,
    injectedByBucket: { companion: 0, shared: 0, work: 0, unclassified: 0 },
    leaks: [],
    error: null,
  }
  try {
    const bucketOf = new Map()
    for (const [cardId, row] of foldModeLedger(readModeLedgerRows(root))) bucketOf.set(cardId, row && row.bucket)
    leak.checkedRecalls = companionRecallRows.length
    for (const r of companionRecallRows) {
      for (const c of Array.isArray(r.injected) ? r.injected : []) {
        const bucket = bucketOf.get(c.id)
        const b = bucket === 'companion' || bucket === 'work' || bucket === 'shared' ? bucket : 'unclassified'
        leak.checkedCards++
        leak.injectedByBucket[b]++
        if (b === 'work' || b === 'unclassified') {
          leak.leaks.push({ at: r.at || null, eventId: r.id || null, cardId: c.id || null, title: c.title || '', bucket: b })
        }
      }
    }
  } catch (e) {
    leak.error = e && e.message ? e.message : String(e)
  }

  // 陪伴模式“像在甩论据”的提醒（只列候选，供复查）。
  const formatFlags = []
  for (const r of companionTurnRows) {
    const reasons = detectArgumentShift(r.assistantText)
    if (reasons.length) {
      formatFlags.push({
        at: r.at || null, id: r.id || null, sessionId: r.sessionId || null, turn: r.turn ?? null,
        reasons, excerpt: String(r.assistantText || '').replace(/\s+/g, ' ').slice(0, 120),
      })
    }
  }
  const companionTurns = stats.companion ? stats.companion.turns : 0

  return {
    version: MODE_TRIAL_VERSION,
    generatedAt: new Date(now).toISOString(),
    since: since === null || since === undefined ? null : (since instanceof Date ? since.toISOString() : String(since)),
    modes: modeList,
    stats,
    byDay,
    leak,
    formatFlags,
    formatFlagRate: companionTurns > 0 ? Math.round((formatFlags.length / companionTurns) * 1000) / 10 : null,
    note: '只读观察：列点/连接词只是复查提醒，不是判错；召回里未归属卡按未分类计；没有正文采集或未绑定的消息不进统计。',
  }
}

export function formatModeTrialReport(review) {
  const L = []
  const label = (m) => (m === 'companion' ? '陪伴模式' : m === 'work' ? '工作模式' : m)
  L.push(`双模式试用观察（生成于 ${review.generatedAt}${review.since ? `，自 ${review.since} 起` : ''}）`)
  for (const m of review.modes) {
    const s = review.stats[m]
    L.push(`【${label(m)}】正文回合 ${s.turns}（用户 ${s.userChars} 字 / 助手 ${s.assistantChars} 字）｜召回 ${s.recalls}（注入 ${s.injectedCards} 卡）｜用到 ${s.uses}${Object.keys(s.useStatus).length ? `（${Object.entries(s.useStatus).map(([k, v]) => `${k} ${v}`).join('、')}）` : ''}｜证据影子 ${s.evidence}（会放行 ${s.answerable} / 会拒答 ${s.withheld}）`)
  }
  if (review.leak.error) {
    L.push(`工作卡泄漏核对：无法核对（归属账本读取失败：${review.leak.error}）`)
  } else {
    const b = review.leak.injectedByBucket
    L.push(`工作卡泄漏核对：检查陪伴模式召回 ${review.leak.checkedRecalls} 次、注入 ${review.leak.checkedCards} 卡次（陪伴 ${b.companion} / 共享 ${b.shared} / 工作 ${b.work} / 未归属 ${b.unclassified}）；疑似泄漏 ${review.leak.leaks.length} 条`)
    for (const x of review.leak.leaks.slice(0, 10)) L.push(`  - ${x.at || '?'} ${x.cardId}（${x.bucket === 'work' ? '工作卡' : '未归属卡'}）${x.title}`)
    if (review.leak.leaks.length > 10) L.push(`  - …另有 ${review.leak.leaks.length - 10} 条见 JSON`)
  }
  const rate = review.formatFlagRate === null ? '—' : `${review.formatFlagRate}%`
  L.push(`陪伴正文「像甩论据」提醒：${review.formatFlags.length} 条 / 陪伴正文 ${review.stats.companion ? review.stats.companion.turns : 0} 回合（${rate}）；只作复查提示，不是判错`)
  for (const f of review.formatFlags.slice(0, 8)) L.push(`  - ${f.at || '?'} ${f.reasons.join('；')}｜${f.excerpt}`)
  if (review.formatFlags.length > 8) L.push(`  - …另有 ${review.formatFlags.length - 8} 条见 JSON`)
  L.push('备注：' + review.note)
  return L.join('\n')
}

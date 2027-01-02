// MODE-2：模式读取层 —— 先按归属过滤可用卡，再按当前模式取生效文风。
// 约束：不改卡片原文/权重；不物理拆库；没有指定模式时保持旧行为；
// 指定模式后即使归属账缺失/为空也按 fail-closed 处理（陪伴只能读陪伴+共享）。
import { readModeLedgerRows, foldModeLedger } from './mode-attribution.js'
import { readStyleLedgerRows, foldStyleLedger, resolveStyle, effectiveStyleText } from './mode-style.js'
import { normalizeActiveMode } from './mode-state.js'

/**
 * 读一次模式上下文（不写盘）。
 * @returns {{mode:string|null, enabled:boolean, filterOff:boolean, ledgerRows:number, styleRows:number,
 *   byCard:Map<string,object>, bucketOf:(id:string)=>string}}
 */
export function readModeContext(root, mode) {
  let m = null
  if (!(mode === null || mode === undefined || String(mode).trim() === '')) m = normalizeActiveMode(mode)
  // 没有指定模式：保持旧行为，不读、也不应用归属账本/文风账（旧测试与旧调用完全不受影响）。
  if (!m) {
    const empty = new Map()
    return {
      mode: null, enabled: false, filterOff: true, ledgerRows: 0, styleRows: 0,
      byCard: empty, styleFolded: { latest: new Map(), history: new Map() },
      bucketOf: () => 'unclassified',
    }
  }
  // 指定了模式：归属账本读坏时直接抛错；账本缺失或为空时同样不启用旧的全量放行，
  // 所有卡按未分类处理——陪伴/共享视图为空，工作视图只看得到未分类，绝不漏工作卡进陪伴。
  const rawRows = readModeLedgerRows(root)
  const ledgerRows = rawRows.length
  const foldedLedger = foldModeLedger(rawRows)
  let styleRows = 0
  let foldedStyle = { latest: new Map(), history: new Map() }
  let styleError = null
  try {
    const srows = readStyleLedgerRows(root)
    styleRows = srows.length
    if (styleRows > 0) foldedStyle = foldStyleLedger(srows)
  } catch (e) {
    // 归属账必须硬失败；文风账损坏不拦召回，所有需文风的卡一律原文兜底并标明。
    styleError = e.message || String(e)
  }
  const bucketOf = (id) => {
    const v = foldedLedger.get(id)
    return v && (v.bucket === 'companion' || v.bucket === 'work' || v.bucket === 'shared') ? v.bucket : 'unclassified'
  }
  const enabled = !!m
  return {
    mode: m,
    enabled,
    filterOff: !enabled,
    ledgerRows,
    styleRows,
    byCard: foldedLedger,
    styleFolded: foldedStyle,
    styleError,
    bucketOf,
  }
}

export function modeAllowsBucket(mode, bucket) {
  if (mode === 'companion') return bucket === 'companion' || bucket === 'shared'
  if (mode === 'work') return true
  return true
}

export function modeAllowsCard(ctx, cardId) {
  if (!ctx || !ctx.enabled) return true
  return modeAllowsBucket(ctx.mode, ctx.bucketOf(String(cardId)))
}

// 返回当前模式读得到、且已按模式口吻准备好的卡片副本（只换 title/body，其余字段不变）。
export function resolveReadableCards(root, cards, { mode, ctx } = {}) {
  const c = ctx || readModeContext(root, mode)
  const out = []
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card || !card.id) continue
    const bucket = c.bucketOf(card.id)
    if (c.enabled && !modeAllowsBucket(c.mode, bucket)) continue
    let effective = card
    let styleStatus = 'original'
    let styleFallback = false
    let styleVersion = 0
    let styleId = null
    let styleNote = ''
    if (c.enabled) {
      const m = c.mode
      const wantsStyle = (m === 'work' && (bucket === 'work' || bucket === 'shared'))
        || (m === 'companion' && (bucket === 'companion' || bucket === 'shared'))
      if (wantsStyle) {
        const st = c.styleError
          ? { status: 'fallback', applied: false, record: null, styleVersion: 0, styleId: null, note: '文风账无法读取，原文兜底' }
          : resolveStyle(root, card, m, { folded: c.styleFolded })
        styleStatus = st.status
        styleVersion = st.styleVersion || 0
        styleId = st.styleId || null
        if (st.applied) {
          effective = effectiveStyleText(card, st.record)
        } else {
          const mustFallback = bucket === 'shared' || (m === 'work' && bucket === 'work')
          styleFallback = mustFallback
          styleNote = mustFallback
            ? (c.styleError ? '文风账无法读取，原文兜底'
              : st.status === 'stale' ? (st.staleReason || '原文已变化，原文兜底')
              : st.status === 'revoked' ? '该模式文风已撤回，原文兜底'
                : '无已批准文风，原文兜底')
            : ''
        }
      } else {
        // 工作模式下陪伴卡：按 D4 保留原文口吻，不做工作化改写，也不算兜底。
        styleStatus = 'original'
      }
    }
    out.push({
      ...effective,
      sourceTitle: card.title,
      sourceBody: card.body,
      ...(c.enabled ? {
        modeBucket: bucket,
        styleStatus,
        styleFallback,
        styleVersion,
        styleId,
        ...(styleNote ? { styleNote } : {}),
      } : {}),
    })
  }
  return out
}

export function modeContextDiagnostics(ctx) {
  if (!ctx || !ctx.enabled) return { mode: ctx?.mode || null, filterOff: true, ledgerRows: ctx?.ledgerRows || 0 }
  const counts = { companion: 0, work: 0, shared: 0, unclassified: 0 }
  for (const row of ctx.byCard.values()) counts[row.bucket] = (counts[row.bucket] || 0) + 1
  return {
    mode: ctx.mode, filterOff: false, ledgerRows: ctx.ledgerRows, buckets: counts,
    ...(ctx.styleError ? { styleError: ctx.styleError } : {}),
  }
}

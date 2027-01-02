// MODE-2：共享/工作卡的分模式口吻版本账本（只增旁挂，不改原文）。
// 状态机：draft（待核对）→ applied（已生效）或 revoked（已撤回）；每次修订都追加新版本行。
// 生效条件：最新 applied 版本的 sourceSha 必须与当前原文 sha256 完全一致，否则原文兜底并标 stale。
import crypto from 'node:crypto'
import { appendJsonl, readText } from './boundary.js'
import { cardSha256, readModeLedgerRows, foldModeLedger } from './mode-attribution.js'

export const STYLE_LEDGER_PATH = 'modes/style-versions.jsonl'
export const STYLE_MODES = Object.freeze(['companion', 'work'])
export const STYLE_STATUSES = Object.freeze(['draft', 'applied', 'revoked'])

function toIso(v) {
  if (v instanceof Date) return v.toISOString()
  if (v && typeof v.toISOString === 'function') return v.toISOString()
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString()
  return new Date().toISOString()
}
function clean(v, max = 4000) { return String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max) }
function normStyleMode(v) {
  const m = String(v ?? '').trim()
  if (!STYLE_MODES.includes(m)) throw new Error(`文风模式只能是 companion 或 work，收到：${m || '空'}`)
  return m
}
function normStyleStatus(v) {
  const s = String(v ?? '').trim()
  if (!STYLE_STATUSES.includes(s)) throw new Error(`文风状态只能是 draft / applied / revoked，收到：${s || '空'}`)
  return s
}
function normalizeStyleRow(row, i) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`文风版本账第 ${i + 1} 行不是对象`)
  if (row.version !== 1 || row.type !== 'style_version') throw new Error(`文风版本账第 ${i + 1} 行 version/type 不对`)
  if (typeof row.cardId !== 'string' || !row.cardId) throw new Error(`文风版本账第 ${i + 1} 行缺 cardId`)
  normStyleMode(row.mode)
  normStyleStatus(row.status)
  if (!Number.isInteger(row.styleVersion) || row.styleVersion < 1) throw new Error(`文风版本账第 ${i + 1} 行 styleVersion 不对`)
  if (typeof row.sourceSha !== 'string' || !/^[0-9a-f]{64}$/.test(row.sourceSha)) throw new Error(`文风版本账第 ${i + 1} 行 sourceSha 不对`)
  if (row.status !== 'revoked') {
    if (typeof row.body !== 'string' || !row.body.trim()) throw new Error(`文风版本账第 ${i + 1} 行缺正文（或按原文逐字稿）`)
  }
  return row
}

export function readStyleLedgerRows(root) {
  const text = readText(root, STYLE_LEDGER_PATH)
  if (text === null) return []
  const rows = []
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim()
    if (!t) return
    let obj
    try { obj = JSON.parse(t) } catch { throw new Error(`文风版本账第 ${i + 1} 行不是合法 JSON`) }
    rows.push(normalizeStyleRow(obj, i))
  })
  return rows
}

// 折叠为 Map<`${cardId}::${mode}`, latestRow>，另带每个 key 的修订历史数组。
// effective=最后一份仍然生效的 applied 版本：新草稿不会顶掉旧生效版；撤回只取消同版本的 applied。
export function foldStyleLedger(rows) {
  const latest = new Map()
  const history = new Map()
  const effective = new Map()
  for (const r of rows) {
    if (r.type !== 'style_version') continue
    const key = `${r.cardId}::${r.mode}`
    latest.set(key, r)
    if (!history.has(key)) history.set(key, [])
    history.get(key).push(r)
    if (r.status === 'applied') effective.set(key, r)
    else if (r.status === 'revoked' && effective.get(key) && effective.get(key).styleVersion === r.styleVersion) effective.delete(key)
  }
  return { latest, history, effective }
}
export function styleKey(cardId, mode) { return `${cardId}::${normStyleMode(mode)}` }

// 文风稿的合法目标：共享卡可写陪伴/工作两侧；陪伴卡只能写陪伴侧，工作卡只能写工作侧。
// 工作模式下陪伴卡必须保留原文（路线图 D4），工作卡也不能伪造陪伴口吻。
export function styleTargetAllowed(bucket, mode) {
  if (bucket === 'shared') return true
  if (bucket === 'companion') return mode === 'companion'
  if (bucket === 'work') return mode === 'work'
  return false
}

// 当前生效文风：取 effective（最后一份 still-applied 版本）且原文 sha 一致；
// latest 另带出最新一行（可能是待核对草稿/撤回记录），两者分开返回。
// status: applied（有可用生效版）| original（没有可用生效版）| stale（生效版基于旧原文）| revoked（撤回且无旧生效版）
export function resolveStyle(root, card, mode, { folded } = {}) {
  const m = normStyleMode(mode)
  const rows = folded || foldStyleLedger(readStyleLedgerRows(root))
  const key = styleKey(card.id, m)
  const latest = rows.latest.get(key) || null
  const effectiveRow = (rows.effective && rows.effective.get(key)) || null
  let rawSha = null
  try { rawSha = cardSha256(root, card) } catch { rawSha = null }
  if (!latest) return { status: 'original', applied: false, record: null, latest: null, rawSha, styleVersion: 0, styleId: null }
  const pendingDraft = latest.status === 'draft' ? latest : null
  const latestStatusHint = latest.status === 'revoked' ? '该模式最新一版文风已撤回，使用原文' : '该模式最新文风仍是草案，未生效，使用原文'
  if (!effectiveRow) {
    return {
      status: latest.status === 'revoked' ? 'revoked' : 'original',
      applied: false, record: null, latest, pendingDraft, rawSha,
      styleVersion: latest.styleVersion, styleId: latest.id,
      note: latestStatusHint,
    }
  }
  const pendingNote = pendingDraft ? `有新的待核对草稿 v${pendingDraft.styleVersion}；批准前继续沿用已生效文风 v${effectiveRow.styleVersion}` : ''
  if (!rawSha || rawSha !== effectiveRow.sourceSha) {
    return {
      status: 'stale', applied: false, record: null, latest, effective: effectiveRow, pendingDraft, rawSha,
      styleVersion: effectiveRow.styleVersion, styleId: effectiveRow.id,
      staleReason: '原文已变化，已批准文风不是基于当前原文；原文兜底',
      ...(pendingDraft ? { note: pendingNote } : {}),
    }
  }
  return {
    status: 'applied', applied: true, record: effectiveRow, latest, effective: effectiveRow, pendingDraft, rawSha,
    styleVersion: effectiveRow.styleVersion, styleId: effectiveRow.id,
    ...(pendingDraft ? { note: pendingNote } : {}),
  }
}

function nextStyleVersion(folded, cardId, mode) {
  const hist = folded.history.get(styleKey(cardId, mode)) || []
  return hist.reduce((mx, r) => Math.max(mx, Number(r.styleVersion) || 0), 0) + 1
}

// 登记一份待核对的模式口吻稿（默认 draft，不生效）。只写旁挂账本。
export function stageStyleVersion(root, card, { mode, title = '', body = '', editor = '曦宝', reason = '', now = new Date(), source = 'manual' } = {}) {
  if (!card || !card.id || !card.file) throw new Error('stageStyleVersion 需要卡片对象（含 id/file）')
  const m = normStyleMode(mode)
  if (!clean(body)) throw new Error('文风稿正文不能为空')
  // 归属账决定合法目标：共享卡双版本；陪伴/工作卡只允许各自这一侧，不能给陪伴卡造工作版或越权写工作卡。
  const bucket = foldModeLedger(readModeLedgerRows(root)).get(card.id)?.bucket
  if (!styleTargetAllowed(bucket, m)) throw new Error(`这张卡的归属（${bucket || '未分类/账本缺失'}）不允许登记 ${m} 文风稿（${card.id}）；陪伴卡只留陪伴原文、工作模式下不另造工作版`)
  const folded = foldStyleLedger(readStyleLedgerRows(root))
  const row = {
    version: 1,
    type: 'style_version',
    id: `style-${crypto.randomUUID()}`,
    cardId: card.id,
    mode: m,
    styleVersion: nextStyleVersion(folded, card.id, m),
    status: 'draft',
    sourceSha: cardSha256(root, card),
    title: clean(title, 300),
    body: clean(body),
    basedOnRawTitle: clean(card.title, 300),
    basedOnRawBodySha: crypto.createHash('sha256').update(String(card.body ?? '')).digest('hex'),
    editor: clean(editor, 80) || '曦宝',
    reason: clean(reason, 500),
    at: toIso(now),
    source: clean(source, 80) || 'manual',
  }
  appendJsonl(root, STYLE_LEDGER_PATH, row)
  return { ok: true, row, key: styleKey(card.id, m) }
}

// 只改「最新一版文风稿」的状态；不删除旧行、不覆盖原稿。
export function setStyleStatus(root, { cardId, mode, status, editor = '曦宝', reason = '', now = new Date(), expectStyleVersion = null, card = null } = {}) {
  const m = normStyleMode(mode)
  const st = normStyleStatus(status)
  const bucket = foldModeLedger(readModeLedgerRows(root)).get(cardId)?.bucket
  if (!styleTargetAllowed(bucket, m)) throw new Error(`这张卡的归属（${bucket || '未分类/账本缺失'}）不允许修改 ${m} 文风状态（${cardId}）`)
  const folded = foldStyleLedger(readStyleLedgerRows(root))
  const key = styleKey(cardId, m)
  const latest = folded.latest.get(key)
  if (!latest) throw new Error(`还没有 ${cardId} 的 ${m} 文风稿，不能改成 ${st}`)
  if (expectStyleVersion !== null && expectStyleVersion !== latest.styleVersion) throw new Error(`文风版本已变化（期望 ${expectStyleVersion}，账本最新 ${latest.styleVersion}），请重读`)
  if (st === 'applied' && latest.status !== 'draft') throw new Error(`只有最新草稿能生效；当前最新状态是 ${latest.status}`)
  if (st === 'applied' && latest.status === 'revoked') {
    // 已撤回的版本不允许直接复活；必须走新版本（stageStyleVersion 再登记）
    throw new Error('已撤回的文风不能直接重新生效；请登记新版本')
  }
  if (st === 'applied') {
    // 批准生效前机器核对：草稿必须基于当前原文，原文变了一律原文兜底，绝不让旧稿生效。
    if (!card || !card.id || card.id !== latest.cardId) throw new Error('文风生效前必须提供对应卡片对象核对原文指纹')
    const currentSha = cardSha256(root, card)
    if (currentSha !== latest.sourceSha) throw new Error('原文已变化或卡片文件指纹不一致，草稿已失效；请重新登记文风稿')
  }
  const row = {
    version: 1,
    type: 'style_version',
    id: `style-${crypto.randomUUID()}`,
    cardId: latest.cardId,
    mode: m,
    styleVersion: latest.styleVersion,
    status: st,
    sourceSha: latest.sourceSha,
    ...(st === 'revoked' ? {} : { title: latest.title || '', body: latest.body || '' }),
    editor: clean(editor, 80) || '曦宝',
    reason: clean(reason, 500),
    at: toIso(now),
    supersedesStatusOf: latest.id,
  }
  appendJsonl(root, STYLE_LEDGER_PATH, row)
  return { ok: true, row, key }
}

export function effectiveStyleText(card, rec) {
  const rawTitle = String(card.title ?? '')
  const title = rec && rec.title ? rec.title : rawTitle
  const body = rec && rec.body ? rec.body : String(card.body ?? '')
  return { ...card, title, body }
}

export function styleLedgerReport(root) {
  const rows = readStyleLedgerRows(root)
  const folded = foldStyleLedger(rows)
  const latest = [...folded.latest.values()]
  const counts = { draft: 0, applied: 0, revoked: 0 }
  for (const r of latest) counts[r.status] += 1
  return { ledgerPath: STYLE_LEDGER_PATH, rows: rows.length, keys: latest.length, counts, latest }
}

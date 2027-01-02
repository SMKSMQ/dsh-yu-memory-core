// 派生向量索引（实验）：原文仍是唯一真相；这里只缓存可重建的向量。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CONFIG, compositeScore } from './contract.js'
import { loadCards, loadUsage, usageEntry, saveUsage, extractClues, recall } from './retrieve.js'
import { listPending, pendingView } from './pending.js'
import { rerankVectorItems, buildRecallQuery } from './rerank.js'
import { readModeContext, resolveReadableCards, modeContextDiagnostics } from './mode-read.js'
import { readNoteStyleRows, foldNoteStyleRows, decoratePendingNote } from './note-style.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CACHE_DIR = '.vector-cache'
const DOC_FORMAT_VERSION = 1
const INSTRUCTION = '为这个句子生成表示以用于检索相关文章：'
const MODEL_KEY = 'bge-small-zh-v1.5/onnx-quantized'
let worker = null
let nextId = 0
let buildLocks = new Map()
let modelShaCache = new Map()
let diskCache = new Map()

export function vectorEmbedText(card) {
  return [card.title, card.topic, (card.clues || []).join(' '), card.section, card.tag, card.useWhen, card.body].filter(Boolean).join('\n')
}
function sha(text) { return crypto.createHash('sha256').update(text).digest('hex') }
// 文风变体键只在「该卡在当前模式有已批准生效文风」时加入缓存；原文向量键永远保留。
// 同一张卡在陪伴/工作两套文风下各自有独立语义向量，但卡 id 仍是同一个。
export function vectorVariantId(cardId, mode) { return `${cardId}::${mode}` }
function modelSha(file) {
  const st = fs.statSync(file); const old = modelShaCache.get(file)
  if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) return old.sha
  const h = sha(fs.readFileSync(file)); modelShaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, sha: h }); return h
}
function atomWrite(file, data) {
  const tmp = file + `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}
function resolvePaths(cfg = {}) {
  const modelDir = path.resolve(cfg.vectorModelDir || process.env.DSH_MEMORY_VECTOR_MODEL || path.join(PLUGIN_ROOT, 'models', 'bge-small-zh-v1.5'))
  const depsDir = cfg.vectorDepsDir || process.env.DSH_MEMORY_VECTOR_DEPS || [path.join(PLUGIN_ROOT, 'vendor', 'embed_env'), path.resolve(PLUGIN_ROOT, '../../../tmp/embed_env')].find((p) => fs.existsSync(p)) || ''
  const pyCandidates = [cfg.vectorPython, process.env.DSH_MEMORY_VECTOR_PYTHON, process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe') : null, 'python'].filter(Boolean)
  const python = pyCandidates.find((p) => fs.existsSync(p)) || 'python'
  return { modelDir, depsDir, python, modelFile: path.join(modelDir, 'onnx_model_quantized.onnx'), worker: path.join(PLUGIN_ROOT, 'scripts', 'vector_worker.py') }
}

export function resolveVectorPaths(root, cfg = {}) {
  const p = resolvePaths(cfg)
  return { ...p, cacheDir: path.join(root, '.vector-cache') }
}
function getWorker(cfg) {
  if (worker && !worker.dead) return worker
  const p = resolvePaths(cfg)
  if (!fs.existsSync(p.modelFile)) throw new Error('找不到本地向量模型：' + p.modelFile)
  if (!fs.existsSync(p.worker)) throw new Error('找不到向量工作脚本：' + p.worker)
  const child = spawn(p.python, [p.worker, '--model', p.modelDir, '--deps', p.depsDir], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const w = { child, dead: false, pending: new Map(), ready: null, stderr: '' }
  w.ready = new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => { w.dead = true; child.kill(); reject(new Error('本地向量服务启动超时')) }, 30000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
        if (!line) continue
        let msg; try { msg = JSON.parse(line) } catch { continue }
        if (msg.ready !== undefined) {
          clearTimeout(timer)
          if (msg.ready) { w.dim = msg.dim; w.loadMs = msg.loadMs; resolve(w) }
          else reject(new Error(msg.error || '向量服务启动失败'))
          continue
        }
        const pending = w.pending.get(msg.id)
        if (pending) { w.pending.delete(msg.id); msg.ok ? pending.resolve(msg) : pending.reject(new Error(msg.error || '向量计算失败')) }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { w.stderr = (w.stderr + d).slice(-2000) })
    child.on('error', (e) => { clearTimeout(timer); w.dead = true; reject(e) })
    child.on('exit', (code) => {
      clearTimeout(timer); w.dead = true
      const err = new Error(`本地向量服务已退出（code ${code}）${w.stderr ? '：' + w.stderr.slice(-300) : ''}`)
      reject(err)
      for (const q of w.pending.values()) q.reject(err)
      w.pending.clear()
      if (worker === w) worker = null
    })
  })
  w.ready.catch(() => {})
  w.request = (op, payload = {}) => new Promise((resolve, reject) => {
    if (w.dead) return reject(new Error('本地向量服务未运行'))
    const id = ++nextId
    w.pending.set(id, { resolve, reject })
    w.child.stdin.write(JSON.stringify({ id, op, ...payload }) + '\n')
  })
  worker = w
  return w
}
export function shutdownVectorWorker() {
  if (!worker) return
  try { worker.child.stdin.end() } catch {}
  try { worker.child.kill() } catch {}
  worker = null
}

function readCache(root, fp) {
  const dir = path.join(root, CACHE_DIR)
  try {
    const mfPath = path.join(dir, 'manifest.json'), binPath = path.join(dir, 'vectors.f32')
    const ms = fs.statSync(mfPath), bs = fs.statSync(binPath)
    const sig = `${ms.mtimeMs}|${ms.size}|${bs.mtimeMs}|${bs.size}`
    const hot = diskCache.get(dir)
    if (hot && hot.sig === sig && hot.modelSha256 === fp.modelSha256) return hot.value
    const manifest = JSON.parse(fs.readFileSync(mfPath, 'utf8'))
    if (manifest.schemaVersion !== 1 || manifest.docFormatVersion !== DOC_FORMAT_VERSION || manifest.model !== MODEL_KEY || manifest.modelSha256 !== fp.modelSha256 || manifest.instruction !== INSTRUCTION || !Array.isArray(manifest.entries)) return { dir, invalid: true, manifest, vectors: new Map() }
    const bin = fs.readFileSync(path.join(dir, 'vectors.f32'))
    if (bin.length !== manifest.entries.length * manifest.dim * 4) return { dir, invalid: true, manifest, vectors: new Map() }
    const vectors = new Map()
    for (let i = 0; i < manifest.entries.length; i++) {
      const e = manifest.entries[i]; const vec = new Float32Array(manifest.dim)
      for (let j = 0; j < manifest.dim; j++) vec[j] = bin.readFloatLE((i * manifest.dim + j) * 4)
      vectors.set(e.id, { hash: e.contentHash, vec })
    }
    const value = { dir, invalid: false, manifest, vectors }
    diskCache.set(dir, { sig, modelSha256: fp.modelSha256, value })
    return value
  } catch { return { dir, invalid: true, missing: true, vectors: new Map(), manifest: null } }
}

export async function ensureVectorIndex(root, cfg = {}, { force = false, diagnostics = true } = {}) {
  const effective = { ...DEFAULT_CONFIG, ...cfg }
  const p = resolvePaths(effective)
  const key = path.resolve(root) + '|' + p.modelDir
  if (buildLocks.has(key)) return buildLocks.get(key)
  const run = (async () => {
    const t0 = performance.now()
    const modelSha256 = modelSha(p.modelFile)
    const { cards, warnings } = loadCards(root)
    const desiredMap = new Map()
    for (const card of cards) {
      const embedText = vectorEmbedText(card)
      desiredMap.set(card.id, { id: card.id, embedText, contentHash: sha(embedText) })
    }
    // MODE-2：同一原库不拆卡；只为「当前生效文风」增加按模式区分的向量变体，便于共享卡两套说法分别被语义召回。
    try {
      for (const mode of ['companion', 'work']) {
        const mctx = readModeContext(root, mode)
        if (!mctx.enabled) continue
        for (const card of resolveReadableCards(root, cards, { ctx: mctx })) {
          if (card.styleStatus !== 'applied' || !card.styleId) continue
          const vid = vectorVariantId(card.id, mode)
          const embedText = vectorEmbedText(card)
          desiredMap.set(vid, { id: vid, embedText, contentHash: sha(embedText) })
        }
      }
    } catch { /* 模式账读坏时不阻塞原文向量缓存；召回端会按模式报错或回退原文 */ }
    const desired = [...desiredMap.values()]
    const cached = force ? { dir: path.join(root, CACHE_DIR), invalid: false, vectors: new Map(), manifest: null } : readCache(root, { modelSha256 })
    const vectors = new Map()
    const toEncode = []
    for (const d of desired) {
      const old = cached.vectors.get(d.id)
      if (old && old.hash === d.contentHash && old.vec.length) vectors.set(d.id, old.vec)
      else toEncode.push(d)
    }
    const removed = [...cached.vectors.keys()].filter((id) => !desired.some((d) => d.id === id)).length
    const invalid = cached.invalid && !cached.missing
    const modelChanged = cached.manifest ? cached.manifest.modelSha256 !== modelSha256 : false
    let status = 'hit'
    if (force || !cached.manifest || invalid || modelChanged) status = modelChanged ? 'rebuild-model' : invalid ? 'rebuild-invalid' : 'full'
    else if (toEncode.length || removed) status = 'incremental'
    if (toEncode.length) {
      const w = getWorker(effective)
      const s = await w.ready
      if (diagnostics) status += `;dim=${s.dim};loadMs=${s.loadMs}`
      for (let i = 0; i < toEncode.length; i += 16) {
        const batch = toEncode.slice(i, i + 16)
        const resp = await w.request('encode_docs', { texts: batch.map((d) => d.embedText) })
        resp.vectors.forEach((arr, idx) => vectors.set(batch[idx].id, Float32Array.from(arr)))
      }
    } else if (!worker && status !== 'hit') {
      // 校验缓存完整性不需要启动模型；真正查询时再启动。
    }
    const dim = vectors.size ? vectors.values().next().value.length : (cached.manifest?.dim || 512)
    const entries = desired.map((d) => ({ id: d.id, contentHash: d.contentHash }))
    const dir = path.join(root, CACHE_DIR)
    if (status !== 'hit') {
      fs.mkdirSync(dir, { recursive: true })
      const buf = Buffer.alloc(entries.length * dim * 4)
      desired.forEach((d, i) => { const v = vectors.get(d.id); for (let j = 0; j < dim; j++) buf.writeFloatLE(v[j], (i * dim + j) * 4) })
      const manifest = { schemaVersion: 1, docFormatVersion: DOC_FORMAT_VERSION, model: MODEL_KEY, modelSha256, dim, instruction: INSTRUCTION, docRecipe: 'title,topic,clues,section,tag,useWhen,body', entries, count: entries.length, updatedAt: new Date().toISOString(), note: '派生缓存：原文是唯一真相，可随时删除重建；不进入召回上下文。' }
      atomWrite(path.join(dir, 'vectors.f32'), buf)
      atomWrite(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    }
    return { vectors, dim, cards, warnings, manifest: { model: MODEL_KEY, modelSha256, dim, count: entries.length }, stats: { status, encoded: toEncode.length, reused: vectors.size - toEncode.length, removed, active: cards.length, cacheDir: dir, elapsedMs: Math.round((performance.now() - t0) * 10) / 10 }, paths: p }
  })()
  buildLocks.set(key, run)
  try { return await run } finally { buildLocks.delete(key) }
}

function cosine(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

export async function recallVector(root, { text = '', clues, context, topK, now = new Date(), cfg = DEFAULT_CONFIG, cooldownMinutes = 0, quotas = false, diagnostics = false, rerank = true, mode = null } = {}) {
  const effective = { ...DEFAULT_CONFIG, ...cfg }
  const rawQuery = String(text || clues || '').trim()
  const query = text && context ? buildRecallQuery(text, context) : rawQuery
  const k = Number.isInteger(topK) && topK > 0 ? Math.min(topK, 20) : Math.max(1, Number(effective.recallTopK) || 6)
  const idx = await ensureVectorIndex(root, effective, { diagnostics: false })
  const modeCtx = readModeContext(root, mode)
  // MODE-2：先按模式过滤到可读卡（并取生效文风），之后的相似度/门槛/重排/配额都只在这批卡上算。
  const cards = resolveReadableCards(root, idx.cards, { ctx: modeCtx })
  const warnings = idx.warnings || []
  const terms = extractClues(root, { text, clues, limit: Number(effective.recallClueLimit) || 8, cards })
  const modeMeta = modeCtx.enabled ? { mode: modeCtx.mode, modeFilterOff: false } : { modeFilterOff: true }
  if (!query) return { clues: terms, top: [], matchedCount: 0, activeCount: cards.length, topK: k, warnings, engine: 'vector', ...modeMeta, ...(diagnostics ? { diagnostics: modeContextDiagnostics(modeCtx) } : {}) }
  const w = getWorker(effective); await w.ready
  const t0 = performance.now()
  const { vector } = await w.request('encode_query', { text: query })
  const queryVec = Float32Array.from(vector)
  const encodeMs = performance.now() - t0
  const minSim = Number.isFinite(Number(effective.vectorMinSimilarity)) ? Number(effective.vectorMinSimilarity) : 0.45
  const usage = loadUsage(root)
  const allScored = cards.map((card) => {
    const vid = modeCtx.enabled && card.styleStatus === 'applied' && card.styleId ? vectorVariantId(card.id, modeCtx.mode) : card.id
    const v = idx.vectors.get(vid) || idx.vectors.get(card.id)
    return v ? { card, sim: cosine(queryVec, v) } : null
  }).filter(Boolean).sort((a, b) => b.sim - a.sim || a.card.id.localeCompare(b.card.id))
  const belowCutoff = allScored.filter((x) => x.sim < minSim)
  let scored = allScored.filter((x) => x.sim >= minSim)
  const matchedCount = scored.length
  const bestRel = scored.length ? scored[0].sim : 0
  let cooled = []
  if (cooldownMinutes > 0) {
    const cut = now.getTime() - cooldownMinutes * 60000
    const before = scored
    scored = scored.filter(({ card }) => { const u = usage.cards[card.id]; return !u?.lastShownAt || !(Number.isFinite(new Date(u.lastShownAt).getTime()) && new Date(u.lastShownAt).getTime() > cut) })
    if (diagnostics) cooled = before.filter((x) => !scored.includes(x)).map((x) => ({ ...x, lastShownAt: usage.cards[x.card.id]?.lastShownAt || null }))
  }
  const scoredItems = scored.map(({ card, sim }) => ({ card, hits: [], relevance: sim, score: compositeScore(card, usage.cards[card.id], now, effective), exempt: !!card.exemptFlag, tier: bestRel > 0 ? Math.round((sim / bestRel) * 10) : 0 }))
  // 语义相似度完成粗筛；再按字面聚焦与当前状态时效/更正做一次轻量重排。
  const reranked = rerank && text ? rerankVectorItems(scoredItems, { cards, query: rawQuery, now }) : { items: scoredItems, meta: { applied: false, version: 'rr2' } }
  const orderedItems = reranked.items
  let items = orderedItems
  let quotaSkipped = []
  if (quotas && items.length) {
    const exQ = Number.isFinite(Number(effective.recallExemptQuota)) ? Math.floor(Number(effective.recallExemptQuota)) : 2
    const tpQ = Number.isFinite(Number(effective.recallTopicQuota)) ? Math.floor(Number(effective.recallTopicQuota)) : 2
    const picked = [], tc = new Map(); let ec = 0
    for (const it of items) {
      if (picked.length >= k) break
      if (it.exempt && ec >= exQ) { if (diagnostics) quotaSkipped.push({ ...it, reason: 'exempt-quota' }); continue }
      const topic = (it.card.topic || it.card.section || '其他').trim().toLowerCase(); const c = tc.get(topic) || 0
      if (c >= tpQ) { if (diagnostics) quotaSkipped.push({ ...it, reason: 'topic-quota' }); continue }
      picked.push(it); tc.set(topic, c + 1); if (it.exempt) ec++
    }
    items = picked
  } else items = items.slice(0, k)
  const pickedIds = new Set(items.map((it) => it.card.id))
  const skippedReason = new Map(quotaSkipped.map((it) => [it.card.id, it.reason]))
  const result = { clues: terms, top: items, matchedCount, activeCount: cards.length, topK: k, warnings, engine: 'vector', ...modeMeta, vector: { minSimilarity: minSim, bestSimilarity: bestRel, encodeMs: Math.round(encodeMs * 100) / 100, cacheStatus: idx.stats.status, cachedCount: idx.stats.active, queryChars: query.length, contextUsed: query !== rawQuery, rerank: reranked.meta } }
  if (diagnostics) result.diagnostics = {
    ...modeContextDiagnostics(modeCtx),
    cooledDown: cooled,
    belowCutoff,
    unmatched: [],
    quotaSkipped,
    ranked: orderedItems.map((it, i) => ({ ...it, rank: i + 1, selected: pickedIds.has(it.card.id), skipped: skippedReason.get(it.card.id) || (pickedIds.has(it.card.id) ? null : 'outside-selection') })),
    counts: { active: cards.length, matched: matchedCount, afterCutoff: matchedCount, afterCooldown: scored.length, selected: items.length },
  }
  return result
}

// 运行时入口：只有配置显式切到 vector 才走本地嵌入；任何异常可回退旧关键词召回。
export async function recallSmart(root, opts = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(opts.cfg || {}) }
  if (cfg.recallEngine !== 'vector') { const r = recall(root, opts); r.engine = 'keyword'; return r }
  try {
    const r = await recallVector(root, opts)
    const now = opts.now || new Date()
    if (r.top.length) {
      const usage = loadUsage(root); const at = typeof now === 'string' ? now : now.toISOString()
      for (const item of r.top) { const e = usageEntry(usage, item.card.id); e.shown += 1; e.lastShownAt = at }
      saveUsage(root, usage)
    }
    const terms = (r.clues || []).map((t) => String(t).trim()).filter(Boolean); const open = listPending(root, { status: 'open', limit: 100, now })
    const pendingMode = (r.mode === 'companion' || r.mode === 'work') ? r.mode : ((opts.mode === 'companion' || opts.mode === 'work') ? opts.mode : null)
    let foldedNotes = null
    if (pendingMode) {
      try { foldedNotes = foldNoteStyleRows(readNoteStyleRows(root)) } catch { foldedNotes = null }
    }
    r.pendingOpen = open.map((p) => {
      const base = pendingView(p, now)
      const view = foldedNotes ? decoratePendingNote(root, base, pendingMode, foldedNotes) : base
      const hay = [view.title, view.body, (view.clues || []).join(' ')].join(' '); const hits = terms.filter((t) => hay.includes(t)); return { ...view, matched: hits.length > 0, hits }
    }).sort((a, b) => (b.matched ? 1 : 0) - (a.matched ? 1 : 0)).slice(0, 20)
    r.pendingOpenTotal = open.length
    return r
  } catch (e) {
    if (cfg.vectorFallback === 'off') throw e
    const r = recall(root, opts)
    r.engine = 'keyword-fallback'; r.vectorError = e.message
    r.warnings = [...(r.warnings || []), '向量召回失败，已回退关键词：' + e.message]
    return r
  }
}

export async function rebuildVectorCache(root, cfg = {}, opts = {}) {
  const r = await ensureVectorIndex(root, cfg, { force: opts.force === true })
  return { ok: true, ...r.stats, dim: r.dim, model: r.manifest.model }
}

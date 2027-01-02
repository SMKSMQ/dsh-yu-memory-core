// GOV-1 自动体检（只读）。用法：node scripts/gov1_auto_audit.mjs [数据根]
// 只读取长期卡、候选、用到账与 MEM-1 旁挂，不写数据根任何文件。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { loadCards } from '../lib/retrieve.js'

const root = path.resolve(process.argv[2] || process.env.YU_MEMORY_ROOT || path.join(os.homedir(), 'yu-memory'))
const { cards } = loadCards(root)

const norm = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
const grams = s => {
  const t = norm(s)
  const set = new Set()
  for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2))
  return set
}
const dice = (a, b) => {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return (2 * inter) / (a.size + b.size)
}

// 1) 近重复：标题或正文二格 Dice ≥ 0.55，并查集成组
const info = cards.map(c => ({ c, tg: grams(c.title), bg: grams(c.body || '') }))
const parent = info.map((_, i) => i)
const find = x => (parent[x] === x ? x : (parent[x] = find(parent[x])))
const union = (a, b) => {
  const ra = find(a), rb = find(b)
  if (ra !== rb) parent[rb] = ra
}
for (let i = 0; i < info.length; i++) {
  for (let j = i + 1; j < info.length; j++) {
    const ts = dice(info[i].tg, info[j].tg), bs = dice(info[i].bg, info[j].bg)
    if (Math.max(ts, bs) >= 0.55) union(i, j)
  }
}
const rawGroups = new Map()
info.forEach((_, i) => {
  const r = find(i)
  if (!rawGroups.has(r)) rawGroups.set(r, [])
  rawGroups.get(r).push(i)
})
const duplicateGroups = []
for (const idxs of rawGroups.values()) {
  if (idxs.length < 2) continue
  const members = idxs.map(i => info[i].c)
  let maxTs = 0, maxBs = 0
  for (let a = 0; a < idxs.length; a++) {
    for (let b = a + 1; b < idxs.length; b++) {
      maxTs = Math.max(maxTs, dice(info[idxs[a]].tg, info[idxs[b]].tg))
      maxBs = Math.max(maxBs, dice(info[idxs[a]].bg, info[idxs[b]].bg))
    }
  }
  duplicateGroups.push({
    members: members.map(c => ({ id: c.id, title: c.title, kind: c.kind, weight: c.weight, exempt: c.exemptFlag ? c.exempt : 'none', file: c.file })),
    maxTitleSim: Number(maxTs.toFixed(2)),
    maxBodySim: Number(maxBs.toFixed(2))
  })
}
duplicateGroups.sort((a, b) => Math.max(b.maxTitleSim, b.maxBodySim) - Math.max(a.maxTitleSim, a.maxBodySim))

// 2) 正文异常：模板残留 / 占位 / 过短（只报原文，不判对错）
const templateRe = /^(weight|tone|topic|scene|clues|createdAt|status|exempt|主题|场景|标签|来源)\s*[:：]/
const templateLines = []
for (const c of cards) {
  const lines = String(c.body || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const bad = lines.filter(l => templateRe.test(l))
  if (bad.length) templateLines.push({ id: c.id, title: c.title, lines: bad })
}
const shortBodies = cards
  .filter(c => String(c.body || '').trim().length < 30)
  .map(c => ({ id: c.id, title: c.title, kind: c.kind, body: c.body }))

// 3) 时效词：只是候选线索，需人工逐条核对
const staleRe = /暂缓|暂停|搁置|已取消|已经取消|已结束|已作废|已过期|已停用|已解决|已了结|不再做|不再使用|不再继续|不做了|先不做|等以后|以后再说|还没做|未落实/
const staleWording = cards
  .filter(c => staleRe.test((c.title || '') + ' ' + (c.body || '')))
  .map(c => ({ id: c.id, title: c.title, hit: (c.title + ' ' + c.body).match(staleRe)[0] }))

// 4) MEM-1 旁挂与来源强度
const metaFile = path.join(root, 'meta', 'cards.jsonl')
const metaLatest = new Map()
if (fs.existsSync(metaFile)) {
  for (const line of fs.readFileSync(metaFile, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try { const m = JSON.parse(line); metaLatest.set(m.cardId, m) } catch {}
  }
}
const metaValues = [...metaLatest.values()]
const sourceKinds = {}
for (const m of metaValues) sourceKinds[m.meta.sourceKind] = (sourceKinds[m.meta.sourceKind] || 0) + 1
const exemptCards = cards.filter(c => c.exemptFlag || (c.exempt && c.exempt !== 'none'))
const exemptWithoutMeta = exemptCards.filter(c => !metaLatest.has(c.id))
const provRe = /原话|来源|来自|出处|截图|照片|日志|测试|报告|命令|代码|链接|文件|记录|聊天记录|你说|他说|我说/
const weakProvenance = cards.filter(c => {
  const m = metaLatest.get(c.id)?.meta
  const hasMetaSrc = m && (m.sourceEventId || m.sourceQuote || m.sourceCardId || m.sourceKind !== 'legacy_unknown')
  const hasFieldSrc = c.eventId || c.source
  return !hasMetaSrc && !hasFieldSrc && !provRe.test(c.body || '')
}).map(c => ({ id: c.id, title: c.title, weight: c.weight, exempt: c.exemptFlag ? c.exempt : 'none' }))

// 5) 用到/权重（只读 weights.json 派生值）
const weightsFile = path.join(root, 'usage', 'weights.json')
const weights = fs.existsSync(weightsFile) ? JSON.parse(fs.readFileSync(weightsFile, 'utf8')).cards || [] : []
const highNeverShownUsed = weights.filter(w => w.weight >= 4 && !w.used && !w.shown)
const highUsedZero = weights.filter(w => w.weight >= 4 && !w.used)

// 6) 候选堆积（按最新快照状态）
const candDir = path.join(root, 'candidates')
const snapshots = []
if (fs.existsSync(candDir)) {
  for (const f of fs.readdirSync(candDir).filter(x => x.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(candDir, f), 'utf8').split(/\r?\n/).filter(Boolean)) {
      try { snapshots.push(JSON.parse(line)) } catch {}
    }
  }
}
const latestCand = new Map()
for (const r of snapshots) latestCand.set(r.id, r)
const statusCount = {}
for (const r of latestCand.values()) statusCount[r.status] = (statusCount[r.status] || 0) + 1
const pendingCandidates = [...latestCand.values()]
  .filter(r => r.status === 'candidate')
  .map(r => ({ id: r.id, title: r.title, createdAt: r.createdAt }))
  .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))

console.log(JSON.stringify({
  root,
  generatedAt: new Date().toISOString(),
  counts: {
    cards: cards.length,
    anchors: cards.filter(c => c.kind === 'anchor').length,
    knowledge: cards.filter(c => c.kind === 'knowledge').length,
    exempt: exemptCards.length,
    metaEntries: metaValues.length,
    metaWithValidTo: metaValues.filter(m => m.meta.validTo).length,
    metaWithSupersedes: metaValues.filter(m => m.meta.supersedes?.length).length,
    metaWithConflicts: metaValues.filter(m => m.meta.conflictsWith?.length).length,
    candidateSnapshots: snapshots.length,
    candidateUnique: latestCand.size,
    candidateStatus: statusCount
  },
  sourceKinds,
  exemptWithoutMeta: exemptWithoutMeta.length,
  duplicateGroups,
  templateLines,
  shortBodies,
  staleWording,
  weakProvenance,
  highWeight: {
    usedZero: highUsedZero.length,
    neverShownUsed: highNeverShownUsed.length,
    neverShownUsedCards: highNeverShownUsed.map(w => ({ id: w.id, title: w.title, weight: w.weight, exempt: w.exempt }))
  },
  pendingCandidates
}, null, 2))

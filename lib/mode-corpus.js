// MODE-2：按模式标签导出干净语料（只读原账本，产出到导出目录；不碰卡片与召回）。
// 原则：只有显式带 mode 标签的新事件才进语料；旧未标数据一律不冒充陪伴或工作语料。
import fs from 'node:fs'
import { readJsonl, readText, resolveInRoot, writeJsonAtomic } from './boundary.js'
import { readConversationTurns } from './mode-turns.js'

export const MODE_CORPUS_DIR = 'exports/mode-corpus'

function stampOf(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function dayFiles(root, relDir) {
  const dir = resolveInRoot(root, relDir)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()
}

function linesOfModeJournal(root) {
  const dir = resolveInRoot(root, 'journal')
  if (!fs.existsSync(dir)) return { rows: [], unlabeled: 0, unparsed: 0 }
  const rows = []
  let unlabeled = 0
  let unparsed = 0
  for (const f of fs.readdirSync(dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.md$/.test(x)).sort()) {
    const day = f.slice(0, 10)
    const text = readText(root, `journal/${f}`) || ''
    for (const line of text.split(/\r?\n/)) {
      const m = /^- (\d{2}:\d{2}) \[source:([^\]]*)\] \[eventId:([^\]]*)\](?: \[mode:(companion|work)\])? (.*)$/.exec(line)
      if (!m) continue
      if (!m[4]) { unlabeled++; continue }
      if (!m[5]) { unparsed++; continue }
      rows.push({ type: 'journal', at: `${day}T${m[1]}:00`, source: m[2], eventId: m[3], mode: m[4], text: m[5], file: `journal/${f}` })
    }
  }
  return { rows, unlabeled, unparsed }
}

function shadowRows(root, dirRel) {
  const rows = []
  let unlabeled = 0
  for (const f of dayFiles(root, dirRel)) {
    for (const ev of readJsonl(root, `${dirRel}/${f}`)) {
      if (!ev || typeof ev !== 'object') continue
      if (ev.mode !== 'companion' && ev.mode !== 'work') { unlabeled++; continue }
      rows.push({ ...ev, file: `${dirRel}/${f}` })
    }
  }
  return { rows, unlabeled }
}

/**
 * 收集各来源中带模式标签的事件，并按目标模式过滤。
 * 返回 { rows, counts, excluded }：counts 是各来源命中条数，excluded 记录未标/其它模式被排除数量。
 */
export function collectModeCorpus(root, { modes = ['companion'] } = {}) {
  const wanted = new Set(modes)
  for (const m of wanted) if (m !== 'companion' && m !== 'work') throw new Error(`不支持导出模式：${m}`)
  const counts = { turns: 0, journal: 0, recall: 0, uses: 0, evidence: 0, total: 0 }
  const excluded = { turns_unlabeled: 0, turns_invalid: 0, journal_unlabeled: 0, recall_unlabeled: 0, uses_unlabeled: 0, evidence_unlabeled: 0, other_mode: 0 }
  const rows = []
  const push = (source, r) => {
    if (!wanted.has(r.mode)) { excluded.other_mode++; return }
    counts[source]++
    counts.total++
    rows.push(r)
  }
  const journal = linesOfModeJournal(root)
  excluded.journal_unlabeled += journal.unlabeled
  for (const r of journal.rows) push('journal', r)

  const turns = readConversationTurns(root)
  excluded.turns_unlabeled += turns.unlabeled
  excluded.turns_invalid += turns.invalid
  for (const t of turns.rows) push('turns', {
    type: 'turn', id: t.id, at: t.at, mode: t.mode, sessionId: t.sessionId, turn: t.turn ?? null,
    userSeqs: Array.isArray(t.userSeqs) ? t.userSeqs : [], assistantSeq: t.assistantSeq ?? null,
    userText: t.userText, assistantText: t.assistantText, file: 'modes/corpus-turns.jsonl',
  })

  const recall = shadowRows(root, 'logs/activation-shadow')
  excluded.recall_unlabeled += recall.unlabeled
  for (const ev of recall.rows) {
    if (ev.type === 'recall') push('recall', {
      type: 'recall', id: ev.id, at: ev.at, mode: ev.mode, source: ev.source, agentId: ev.agentId ?? null,
      query: ev.query || '', engine: ev.engine || null, topK: ev.topK ?? null,
      injected: Array.isArray(ev.injected) ? ev.injected.map((x) => ({ id: x.id, rank: x.rank, relevance: x.relevance, title: x.title })) : [],
      file: ev.file,
    })
    else if (ev.type === 'use') push('uses', {
      type: 'use', id: ev.id, at: ev.at, mode: ev.mode, cardId: ev.cardId, conversationId: ev.conversationId ?? null,
      status: ev.status || null, matchedBy: ev.matchedBy ?? null, rank: ev.rank ?? null, file: ev.file,
    })
  }
  const evidence = shadowRows(root, 'logs/evidence-shadow')
  excluded.evidence_unlabeled += evidence.unlabeled
  for (const ev of evidence.rows) {
    if (ev.type !== 'evidence_shadow') continue
    push('evidence', {
      type: 'evidence_shadow', id: ev.id, at: ev.at, mode: ev.mode, source: ev.source, agentId: ev.agentId ?? null,
      query: ev.query || '', engine: ev.engine || null, top1Score: ev.top1Score ?? null,
      candidateCount: ev.candidateCount ?? null, answerable: ev.answerable ?? null, wouldWithhold: ev.wouldWithhold ?? null,
      file: ev.file,
    })
  }
  return { rows, counts, excluded }
}

export function exportModeCorpus(root, { modes = ['companion'], out = null, now = new Date() } = {}) {
  const corpus = collectModeCorpus(root, { modes })
  const stamp = stampOf(now)
  const label = modes.join('+')
  const outRel = out ? String(out).replaceAll('\\', '/').replace(/^\/+|\/+$/g, '') : `${MODE_CORPUS_DIR}/${label}-${stamp}`
  if (!outRel || outRel.includes('..')) throw new Error('导出目录必须是数据根内的相对路径')
  const lines = corpus.rows.map((r) => JSON.stringify(r)).join('\n') + (corpus.rows.length ? '\n' : '')
  const manifest = {
    version: 1,
    exportedAt: new Date(now).toISOString(),
    modes: [...modes],
    files: { corpus: `${outRel}/corpus.jsonl`, manifest: `${outRel}/manifest.json` },
    counts: corpus.counts,
    excluded: corpus.excluded,
    note: '只导出显式带 mode 标签的事件；未标 mode 的历史数据全部排除，不猜测、不冒充任何一侧语料。',
  }
  const corpusAbs = resolveInRoot(root, `${outRel}/corpus.jsonl`)
  fs.mkdirSync(resolveInRoot(root, outRel), { recursive: true })
  fs.writeFileSync(corpusAbs, lines, 'utf8')
  writeJsonAtomic(root, `${outRel}/manifest.json`, manifest)
  return { ok: true, outDir: outRel, files: manifest.files, counts: corpus.counts, excluded: corpus.excluded, manifest }
}

export function formatModeCorpusReport(result) {
  const c = result.counts
  const e = result.excluded
  const label = (m) => (m === 'companion' ? '陪伴模式' : m === 'work' ? '工作模式' : m)
  return [
    `模式语料已导出：${result.outDir}`,
    `模式：${result.manifest.modes.map(label).join('/')}｜正文回合 ${c.turns ?? 0}｜小账本 ${c.journal}｜召回 ${c.recall}｜用到 ${c.uses}｜证据影子 ${c.evidence}｜合计 ${c.total}`,
    `排除：未标/旧格式正文 ${e.turns_unlabeled ?? 0}｜坏正文行 ${e.turns_invalid ?? 0}｜未标小账本 ${e.journal_unlabeled}｜未标召回 ${e.recall_unlabeled}｜未标用到 ${e.uses_unlabeled ?? 0}｜未标证据 ${e.evidence_unlabeled}｜非目标模式事件 ${e.other_mode}`,
  ].join('\n')
}

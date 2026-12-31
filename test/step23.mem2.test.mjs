// Step 23 MEM-2 情感峰值轻标记：复核时给候选卡加有/无标记 + 一句为何要紧；
// 只追加候选快照，不改原文/权重/召回；晚间初筛和候选卡里优先看见；转正时保留标签。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import { addCandidate, toLocalIso } from '../lib/capture.js'
import { initialReview, promoteCandidate, findCandidate } from '../lib/consolidate.js'
import { markEmotionalPeak, formatEmotionalPeak, isEmotionalPeak } from '../lib/emotional-peak.js'

const log = (s) => console.log('  ✓ ' + s)
const roots = []
let passed = 0
function ok(name, fn) { fn(); passed += 1; log(name) }
async function okAsync(name, fn) { await fn(); passed += 1; log(name) }
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mem2-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
const T = (s) => new Date(s)

try {
  ok('23.1 审批时标峰值：只追加候选快照、原文一字不动、可取消、缺理由/超长都拒绝', () => {
    const root = freshRoot('mark')
    const a = addCandidate(root, { id: 'cand-mem2-a', eventId: 'evt-a', title: '他轻声说舍不得', body: '那天晚上他把话说得很轻。', clues: '舍不得,晚上', createdAt: '2026-12-31T08:00:00+08:00' })
    const file = path.join(root, a.file)
    const firstLine = fs.readFileSync(file, 'utf8').trim().split('\n')[0]
    const now = T('2026-12-31T21:00:00+08:00')
    const r1 = markEmotionalPeak(root, { candidateId: a.id, peakWhy: '  他轻轻说了句  别走  ' }, { now })
    assert.equal(r1.changed, true)
    assert.equal(r1.candidate.emotionalPeak, true)
    assert.equal(r1.candidate.peakWhy, '他轻轻说了句 别走')
    assert.equal(r1.candidate.peakMarkedAt, toLocalIso(now))
    assert.equal(r1.candidate.updatedAt, toLocalIso(now))
    assert.equal(r1.candidate.title, '他轻声说舍不得')
    assert.equal(r1.candidate.body, '那天晚上他把话说得很轻。')
    assert.equal(r1.candidate.weight, undefined)
    assert.equal(r1.candidate.status, 'candidate')
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(lines[0], firstLine)
    assert.equal(isEmotionalPeak(findCandidate(root, a.id).record), true)
    assert.match(formatEmotionalPeak(findCandidate(root, a.id).record), /^★情感峰值｜为何要紧：他轻轻说了句 别走$/)
    assert.equal(fs.existsSync(path.join(root, 'usage', 'usage.json')), false, '标记不该写用到账')

    const r2 = markEmotionalPeak(root, { candidateId: a.id, peakWhy: '他轻轻说了句 别走' }, { now })
    assert.equal(r2.changed, false)
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2)

    assert.throws(() => markEmotionalPeak(root, { candidateId: a.id, peakWhy: '   ' }), /peakWhy 必填/)
    assert.throws(() => markEmotionalPeak(root, { candidateId: a.id, peakWhy: '字'.repeat(121) }), /最多 120 字/)
    assert.throws(() => markEmotionalPeak(root, { candidateId: 'cand-missing', peakWhy: '好' }), /找不到候选/)
    assert.throws(() => addCandidate(root, { eventId: 'bad', title: '缺理由', body: 'x', emotionalPeak: true }), /候选卡字段不合法/)

    const r3 = markEmotionalPeak(root, { candidateId: a.id, emotionalPeak: false, peakWhy: '不写了' }, { now })
    assert.equal(r3.changed, true)
    assert.equal(r3.candidate.emotionalPeak, false)
    assert.equal('peakWhy' in r3.candidate, false)
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 3)
    assert.equal(formatEmotionalPeak(findCandidate(root, a.id).record), '')
    log('只追加快照；原文/权重/用到账都不动；取消清掉理由；坏输入返回错误')
  })

  ok('23.2 复核排序：峰值卡在今天候选、往期候选两部分都优先看见，其余仍按时间顺序', () => {
    const root = freshRoot('order')
    const put = (id, createdAt, title) => addCandidate(root, { id, eventId: 'evt-' + id, title, body: '正文 ' + title, createdAt })
    put('cand-a1', '2026-12-31T08:00:00+08:00', '今天普通早')
    put('cand-a2', '2026-12-31T09:00:00+08:00', '今天峰值')
    put('cand-a3', '2026-12-31T10:00:00+08:00', '今天普通晚')
    put('cand-a4', '2026-12-31T07:00:00+08:00', '今天峰值更早')
    put('cand-c1', '2026-12-30T09:00:00+08:00', '昨天普通')
    put('cand-c2', '2026-12-30T07:00:00+08:00', '昨天峰值')
    markEmotionalPeak(root, { candidateId: 'cand-a2', peakWhy: '他说这句话的时候我没出声' })
    markEmotionalPeak(root, { candidateId: 'cand-a4', peakWhy: '早上那一眼很舍不得' })
    markEmotionalPeak(root, { candidateId: 'cand-c2', peakWhy: '那晚聊到很晚' })
    const r = initialReview(root, { day: '2026-12-31', now: T('2026-12-31T22:30:00+08:00') })
    assert.deepEqual(r.nominations.map((c) => c.id), ['cand-a4', 'cand-a2', 'cand-a1', 'cand-a3'])
    assert.deepEqual(r.carriedOver.map((c) => c.id), ['cand-c2', 'cand-c1'])
    assert.deepEqual(r.log.nominations, ['cand-a4', 'cand-a2', 'cand-a1', 'cand-a3'])
    assert.deepEqual(r.log.carriedOver, ['cand-c2', 'cand-c1'])
    assert.equal(r.nominations.length, 4, '还是全部提名，不是只提名峰值')
    log('两组都 peak-first；普通候选一个没少，组内仍按 createdAt')
  })

  ok('23.3 转正保留标签：锚点卡带 emotional_peak / peak_why，候选快照也留着；非峰值卡不带', () => {
    const root = freshRoot('promote')
    const a = addCandidate(root, { id: 'cand-mem2-p', eventId: 'evt-p', title: '一个舍不得的晚上', body: '正文不该被标签改动。', createdAt: '2026-12-31T09:00:00+08:00' })
    const b = addCandidate(root, { id: 'cand-mem2-n', eventId: 'evt-n', title: '普通的晚上', body: '普通正文。', createdAt: '2026-12-31T08:00:00+08:00' })
    markEmotionalPeak(root, { candidateId: a.id, peakWhy: '他把辞职说得很轻，我却听出舍不得。' })
    const p = promoteCandidate(root, { candidateId: a.id, weight: 4, tone: '认真', topic: '关系', cardId: 'card-mem2-peak' }, { now: T('2026-12-31T10:00:00+08:00') })
    assert.equal(p.candidate.emotionalPeak, true)
    assert.equal(p.candidate.peakWhy, '他把辞职说得很轻，我却听出舍不得。')
    assert.equal(p.candidate.status, 'promoted')
    const text = fs.readFileSync(path.join(root, 'anchors', 'card-mem2-peak.md'), 'utf8')
    assert.match(text, /^emotional_peak: true$/m)
    assert.match(text, /^peak_why: "他把辞职说得很轻，我却听出舍不得。"$/m)
    assert.match(text, /正文不该被标签改动。/)
    promoteCandidate(root, { candidateId: b.id, weight: 3, cardId: 'card-mem2-normal' }, { now: T('2026-12-31T10:01:00+08:00') })
    const normal = fs.readFileSync(path.join(root, 'anchors', 'card-mem2-normal.md'), 'utf8')
    assert.equal(/emotional_peak|peak_why/.test(normal), false)
    assert.throws(() => markEmotionalPeak(root, { candidateId: a.id, peakWhy: '已经转正了' }), /只有 candidate 才能/)
    log('转正后锚点卡保留标签与理由；非峰值卡不带；已转正候选不能再改')
  })

  await okAsync('23.4 工具层：memory_emotional_peak 注册，标/查/取消、晚间初筛可见、错误可读', async () => {
    const root = freshRoot('tools')
    const mod = await import('../index.js')
    const tools = new Map()
    const ctx = { tools: { register: (t) => tools.set(t.name, t) }, systemPrompt: { section: () => () => {} } }
    mod.apply(ctx, { root })
    assert.equal(tools.size, 30)
    assert.equal(tools.has('memory_emotional_peak'), true)
    const st = await tools.get('memory_status').execute({})
    assert.match(st.text, /MEM-2 情感峰值轻标记/)
    assert.match(st.text, /memory_emotional_peak/)
    const c1 = await tools.get('memory_candidate').execute({ eventId: 'tool:plain', title: '工具里普通的一条', body: '普通正文' })
    const c2 = await tools.get('memory_candidate').execute({ eventId: 'tool:peak', title: '工具里峰值的一条', body: '峰值正文' })
    const id1 = /已记候选卡：(cand-[^\n]+)/.exec(c1.text)[1]
    const id2 = /已记候选卡：(cand-[^\n]+)/.exec(c2.text)[1]
    const mark = await tools.get('memory_emotional_peak').execute({ candidateId: id2, peakWhy: '他第一次在我面前红着眼说舍不得' })
    assert.match(mark.text, /已标情感峰值/)
    assert.match(mark.text, /他第一次在我面前红着眼说舍不得/)
    assert.match(mark.text, /不改|都没动/)
    const list = await tools.get('memory_candidates').execute({})
    const listLines = list.text.split('\n').slice(1)
    assert.equal(listLines.length, 2)
    assert.ok(listLines[0].includes(id2), '峰值卡排第一')
    assert.match(listLines[0], /★情感峰值：他第一次在我面前红着眼说舍不得/)
    assert.equal(listLines[1].includes('★情感峰值'), false)
    const ev = await tools.get('memory_evening_screen').execute({})
    assert.match(ev.text, /当天候选 2 条（全部提名）/)
    assert.match(ev.text, /★情感峰值｜为何要紧：他第一次在我面前红着眼说舍不得/)
    assert.ok(ev.text.indexOf(id2) < ev.text.indexOf(id1), '初筛清单里峰值卡排在普通卡前面')
    const bad = await tools.get('memory_emotional_peak').execute({ candidateId: id2, peakWhy: '' })
    assert.match(bad.text, /情感峰值标记没记上/)
    assert.match(bad.text, /peakWhy 必填/)
    const missing = await tools.get('memory_emotional_peak').execute({ candidateId: 'cand-does-not-exist', peakWhy: 'x' })
    assert.match(missing.text, /找不到候选/)
    const un = await tools.get('memory_emotional_peak').execute({ candidateId: id2, emotionalPeak: false })
    assert.match(un.text, /已取消情感峰值标记/)
    const list2 = await tools.get('memory_candidates').execute({})
    assert.equal(list2.text.includes('★情感峰值：'), false)
    log('新工具注册、候选与初筛可见、取消生效、坏输入有可读提示')
  })
} finally {
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch {} }
}

console.log(`\n通过 ${passed} 项`)

// Step 13 回归：工作记忆第一版——工作教训先当「知识卡胚子」，由收尾 AI 自愿提名，复核后才转正。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkg = path.dirname(here)
const read = (rel) => fs.readFileSync(path.join(pkg, rel), 'utf8')

const { ensureRoot } = await import('../lib/boundary.js')
const { addCandidate, listCandidates } = await import('../lib/capture.js')
const { loadCards } = await import('../lib/retrieve.js')

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-memory-step13-'))
  ensureRoot(root)
  try { return fn(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}

const passed = []
async function ok(name, fn) {
  try { await fn(); passed.push(name); console.log('通过 ' + name) }
  catch (e) { console.log('FAIL ' + name + ' - ' + (e.stack || e.message)); process.exitCode = 1 }
}

await ok('13.1 候选契约接纳工作教训（知识卡胚子）并保留全部字段，拒绝非法 kindHint', () => withRoot((root) => {
  const r = addCandidate(root, {
    eventId: 'evt-lesson-contract',
    kindHint: 'knowledge',
    title: '回归测试要先复现失败再改代码',
    body: '修行为缺陷前，先写一个能稳定复现 bug 的断言，确认它确实失败，再改到通过。',
    content: '修行为缺陷前，先写一个能稳定复现 bug 的断言，确认它确实失败，再改到通过。',
    useWhen: '修复已有功能、且行为可以用自动化测试验证时',
    notWhen: '纯视觉审美判断或紧急线上止血压根没法先写测试时，不要硬套',
    section: '代码工程',
    tag: '测试',
    source: '真实修复经过与回归测试结果',
    evidence: '先看到新断言失败，改后全组测试通过',
    clues: ['回归测试', '复现失败', '修 bug', '断言'],
    weightHint: 4,
  }, { now: new Date('2026-12-24T21:00:00+08:00') })
  assert.equal(r.record.status, 'candidate')
  assert.equal(r.record.kindHint, 'knowledge')
  assert.equal(r.record.content, '修行为缺陷前，先写一个能稳定复现 bug 的断言，确认它确实失败，再改到通过。')
  assert.equal(r.record.useWhen, '修复已有功能、且行为可以用自动化测试验证时')
  assert.equal(r.record.notWhen, '纯视觉审美判断或紧急线上止血压根没法先写测试时，不要硬套')
  assert.equal(r.record.section, '代码工程')
  assert.equal(r.record.tag, '测试')
  assert.equal(r.record.source, '真实修复经过与回归测试结果')
  assert.equal(r.record.evidence, '先看到新断言失败，改后全组测试通过')
  assert.equal(r.record.weightHint, 4)
  assert.deepEqual(r.record.clues, ['回归测试', '复现失败', '修 bug', '断言'])
  // 没有亲历证据也不强求出错，但不该默认编造一条。
  const plain = addCandidate(root, { eventId: 'evt-lesson-no-evidence', kindHint: 'knowledge', title: '排错先看日志', body: '先读完整错误再猜原因。', content: '先读完整错误再猜原因。' }, { now: new Date('2026-12-24T21:01:00+08:00') })
  assert.equal(Object.hasOwn(plain.record, 'evidence'), false)
  assert.throws(() => addCandidate(root, { eventId: 'evt-bad-kind', kindHint: 'tool', title: 'x', body: 'y', content: 'y' }, { now: new Date() }), /kindHint/)
}))

await ok('13.2 memory_lesson 工具把好教训记成未转正候选，界面读得到；空题/缺证据重复字段有可读错误', async () => withRoot(async (root) => {
  const mod = await import('../index.js')
  const tools = new Map()
  mod.apply({ tools: { register: (t) => tools.set(t.name, t) }, effect() {} }, { root })
  assert.ok(tools.has('memory_lesson'), '应注册 memory_lesson 工具')
  const lesson = tools.get('memory_lesson')
  assert.match(lesson.description, /教训候选（知识卡胚子）/)
  assert.match(lesson.description, /知识卡胚子/)
  assert.match(lesson.description, /写入的是 candidate 候选/)
  assert.match(lesson.description, /不会自动变长期记忆/)
  const out = await lesson.execute({
    eventId: 'evt-lesson-tool-1', title: '先复现失败再修代码', content: '先写能复现问题的检查，确认失败，再动手改。',
    useWhen: '已有功能的可验证缺陷', notWhen: '没时间补测试的紧急止血', section: '代码工程', tag: '测试',
    source: '这次修回归测试的经过', evidence: '先红后绿', clues: '回归测试,先写断言,修 bug', weightHint: 4,
  })
  assert.match(out.text, /已记工作教训候选（知识卡胚子，仍是 candidate，未转正）：cand-/)
  const list = await tools.get('memory_candidates').execute({ limit: 10 })
  assert.match(list.text, /工作教训|知识卡胚子/)
  assert.match(list.text, /先复现失败再修代码/)
  const cands = listCandidates(root, { status: 'candidate' })
  assert.equal(cands.length, 1)
  assert.equal(cands[0].kindHint, 'knowledge')
  assert.equal(cands[0].section, '代码工程')
  assert.equal(cands[0].useWhen, '已有功能的可验证缺陷')
  assert.equal(cands[0].notWhen, '没时间补测试的紧急止血')
  assert.equal(cands[0].evidence, '先红后绿')
  assert.equal(cands[0].tone, '')
  const status = await tools.get('memory_status').execute({})
  assert.match(status.text, /memory_lesson/)
  // 参数不对只返回可读失败文字，不抛异常、不留半条候选。
  const bad = await lesson.execute({ eventId: 'evt-lesson-bad', title: '', content: '没有标题' })
  assert.match(bad.text, /工作教训候选没记上/)
  const badWeight = await lesson.execute({ eventId: 'evt-lesson-bad2', title: '坏权重', content: 'x', weightHint: 9 })
  assert.match(badWeight.text, /工作教训候选没记上/)
  assert.equal(listCandidates(root, { status: 'candidate' }).length, 1)
}))

await ok('13.3 默认复核转正成知识条目并继承全部字段；入馆后可被召回；仍是候选时不会进长期检索', async () => withRoot(async (root) => {
  const mod = await import('../index.js')
  const tools = new Map()
  mod.apply({ tools: { register: (t) => tools.set(t.name, t) }, effect() {} }, { root })
  await tools.get('memory_lesson').execute({
    eventId: 'evt-lesson-tool-2', title: '改公开行为要先跑失败用例', content: '能用自动化断言描述的缺陷，先确认新断言在旧代码上失败，再修到通过。',
    useWhen: '稳定性/逻辑修复可自动验证时', notWhen: '纯审美偏好或紧急止血时', section: '代码工程', tag: '回归测试',
    source: '一次真实回归修复经过', evidence: '失败断言与修复后全绿记录', clues: '回归测试,失败用例,缺陷修复,验证', weightHint: 4,
  })
  const cand = listCandidates(root, { status: 'candidate' })[0]
  assert.equal(loadCards(root).cards.length, 0, '候选态不进长期馆藏')
  const promotedOut = await tools.get('memory_promote').execute({ candidateId: cand.id, weight: 4 })
  assert.match(promotedOut.text, /已转为 promoted/)
  assert.equal(listCandidates(root, { status: 'candidate' }).length, 0)
  const cards = loadCards(root).cards
  assert.equal(cards.length, 1)
  const card = cards[0]
  assert.equal(card.kind, 'knowledge', '知识卡胚子默认转成知识条目，不是锚点')
  assert.equal(card.weight, 4)
  assert.equal(card.section, '代码工程')
  assert.equal(card.tag, '回归测试')
  assert.equal(card.source, '一次真实回归修复经过')
  assert.equal(card.useWhen, '稳定性/逻辑修复可自动验证时')
  assert.equal(card.notWhen, '纯审美偏好或紧急止血时')
  assert.match(card.body, /先确认新断言在旧代码上失败/)
  assert.doesNotMatch(card.body, /一个真实教训标题/)
  assert.deepEqual(card.clues, ['回归测试', '失败用例', '缺陷修复', '验证'])
  assert.equal(fs.existsSync(path.join(pkg, 'test')), true)
  assert.equal(fs.readdirSync(path.join(root, 'anchors')).length, 0)
  assert.equal(fs.readdirSync(path.join(root, 'knowledge', 'entries')).length, 1)
}))

await ok('13.4 显式说转锚点或普通候选仍走原路，不被 defaults 误伤', () => withRoot(async (root) => {
  const mod = await import('../index.js')
  const tools = new Map()
  mod.apply({ tools: { register: (t) => tools.set(t.name, t) }, effect() {} }, { root })
  await tools.get('memory_lesson').execute({ eventId: 'evt-as-anchor', title: '其实是一次经历', content: '这条想留成事件。', section: '经历', clues: '经历' })
  const lesson = listCandidates(root, { status: 'candidate' })[0]
  const forced = await tools.get('memory_promote').execute({ candidateId: lesson.id, weight: 3, kind: 'anchor', title: '其实是一次经历', body: '某天发生的具体事。' })
  assert.match(forced.text, /已转为 promoted/)
  let c = loadCards(root).cards
  assert.equal(c.length, 1)
  assert.equal(c[0].kind, 'anchor')
  const plain = await tools.get('memory_candidate').execute({ eventId: 'evt-plain', title: '普通候选', body: '不是工作教训。' })
  assert.match(plain.text, /已记候选卡/)
  const p = listCandidates(root, { status: 'candidate' })[0]
  await tools.get('memory_promote').execute({ candidateId: p.id, weight: 3 })
  c = loadCards(root).cards
  assert.equal(c.length, 2)
  assert.equal(c.find((x) => x.title === '普通候选').kind, 'anchor')
}))

await ok('13.5 复核对工作教训预选知识卡、显示证据与适用边界；工具说明/规则/规约都把“收尾提名、不自动转正”说清', () => {
  const client = read('client.js')
  assert.match(client, /c\.kind \|\| c\.kindHint \|\| 'anchor'/)
  assert.match(client, /工作教训/)
  assert.match(client, /c\.evidence/)
  assert.match(client, /知识卡胚子/)
  assert.match(client, /适用边界|什么时候适用|何时适用/)
  assert.match(client, /如果这次没真教训，跳过它就行/)
  const routine = read('lib/routine.js')
  assert.match(routine, /8\. 工作记忆在收尾时留一手/)
  assert.match(routine, /memory_lesson/)
  assert.match(routine, /普通的“干完了/)
  assert.match(routine, /不自动转正/)
  const guide = read('docs/给AI的记忆核心使用规约.md')
  assert.match(guide, /工作教训怎么提名（v0\.24）/)
  assert.match(guide, /memory_lesson/)
  assert.match(guide, /知识卡胚子/)
  assert.match(guide, /可复用|可迁移/)
  assert.match(guide, /没有真教训就跳过/)
  assert.match(guide, /别把它说成已经学会或自动入馆/)
  const idx = read('index.js')
  assert.match(idx, /教训候选（知识卡胚子）/)
  const p = JSON.parse(read('package.json'))
  assert.equal(p.version, '0.25.1')
  assert.ok(p.scripts.test.includes('step13.worklesson.test.mjs'))
  assert.ok(p.scripts.test.includes('step12.recovery.test.mjs'))
})

if (process.exitCode) process.exit(process.exitCode)
console.log(`step13 通过 ${passed.length} 项`)

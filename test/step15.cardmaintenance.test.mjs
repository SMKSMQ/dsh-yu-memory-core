// v0.25 旧卡维护后端验收：只用临时空库，不碰真实记忆。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { ensureRoot, resolveInRoot } from '../lib/boundary.js'
import { PATHS, DEFAULT_CONFIG } from '../lib/contract.js'
import { parseFrontmatter } from '../lib/retrieve.js'
import { createMemoryService, handleMemoryApi, API_PREFIX } from '../lib/webapi.js'
import {
  editCard, archiveCard, retireCard, restoreCard, rollbackMaintenance, rollbackBatch,
  listAllCards, listMaintenance, listCardHistory, listMigrations,
  migrateCardSchema, serializeCard,
} from '../lib/cards.js'

const passed = []
const results = []
async function ok(name, fn) {
  try { await fn(); passed.push(name); results.push(`PASS ${name}`); process.stdout.write(`PASS ${name}\n`) }
  catch (e) { process.exitCode = 1; results.push(`FAIL ${name} - ${e.stack || e.message}`); process.stdout.write(`FAIL ${name} - ${e.stack || e.message}\n`) }
}
function freshRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-cards-v025-'))
  ensureRoot(root)
  return root
}
let seq = 0
function seed(root, { kind = 'anchor', id, title, body = '第一版正文，原文要留着。', weight = 3, topic = '工作', tone = '认真', status = 'active', extra = {} } = {}) {
  const dir = kind === 'knowledge' ? PATHS.knowledgeEntriesDir : PATHS.anchorsDir
  fs.mkdirSync(resolveInRoot(root, dir), { recursive: true })
  const now = new Date(2026, 11, 1, 10, seq++).toISOString()
  const meta = {
    id, kind, title, weight, tone, status, revision: 1,
    createdAt: now, updatedAt: now,
    ...(kind === 'knowledge'
      ? { topic, section: '测试分区', tag: '测试标签', clues: ['测试线索一', '测试线索二'], source: '手写', useWhen: '需要验证时', notWhen: '不适用时' }
      : { topic, scene: '测试场合', clues: ['测试线索一', '测试线索二'] }),
    ...extra,
  }
  const file = `${dir}/${id}.md`
  fs.writeFileSync(resolveInRoot(root, file), serializeCard(meta, body), 'utf8')
  return resolveInRoot(root, file)
}
function code(fn, expected, label = '') {
  let got = null
  try { fn() } catch (e) { got = e }
  assert.ok(got, `${label || expected} 应抛出 ${expected}`)
  assert.equal(got.code, expected, `${label || expected} 实际错误：${got.code} ${got.message}`)
  return got
}
function clean(root) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* 临时库清理失败不影响断言 */ } }
const t0 = (min) => new Date(2026, 11, 27, 10, min, 0)

await ok('15.1 编辑普通锚点/知识卡：保留未知字段、存改前快照、算修订与真实变化、requestId 幂等', async () => {
  const root = freshRoot()
  try {
    const aFile = seed(root, { id: 'card-a', title: '旧标题', extra: { mood: '温', customFlag: true } })
    const kFile = seed(root, { kind: 'knowledge', id: 'know-k', title: '旧知识', topic: '工程' })
    const origA = fs.readFileSync(aFile, 'utf8')
    const origK = fs.readFileSync(kFile, 'utf8')
    const r = editCard(root, 'card-a', {
      title: '新标题', body: ' 改好的正文。 ', weight: 4, tone: '笑',
      clues: ' 新线索甲，新线索乙、新线索甲 ', topic: '日常', scene: '新的场合',
    }, { expectedRevision: 1, reason: '把写错的标题和正文改好', requestId: 'req-edit-a', now: t0(1) })
    assert.equal(r.ok, true); assert.equal(r.replay, false)
    assert.deepEqual([...r.record.changedFields].sort(), ['body', 'clues', 'scene', 'title', 'tone', 'topic', 'weight'].sort())
    const nowA = fs.readFileSync(aFile, 'utf8')
    const p = parseFrontmatter(nowA)
    assert.equal(p.meta.title, '新标题'); assert.equal(p.meta.body, undefined)
    assert.equal(p.meta.weight, 4); assert.equal(p.meta.tone, '笑')
    assert.deepEqual(p.meta.clues, ['新线索甲', '新线索乙'])
    assert.equal(p.meta.topic, '日常'); assert.equal(p.meta.scene, '新的场合')
    assert.equal(p.meta.revision, 2); assert.ok(p.meta.updatedAt)
    assert.equal(p.meta.mood, '温'); assert.equal(p.meta.customFlag, true, '未知字段不能丢')
    assert.equal(p.body, '改好的正文。')
    assert.equal(p.meta.id, 'card-a'); assert.equal(p.meta.kind, 'anchor'); assert.equal(p.meta.status, 'active'); assert.equal(p.meta.revision, 2)
    // 改前快照就是原封不动的原文。
    assert.equal(fs.readFileSync(resolveInRoot(root, r.record.before.historyFile), 'utf8'), origA)
    const hist = listCardHistory(root, 'card-a')
    assert.equal(hist.length, 1); assert.equal(hist[0].action, 'edit')
    const logs = listMaintenance(root, { cardId: 'card-a' })
    assert.equal(logs.length, 1); assert.equal(logs[0].action, 'edit')
    assert.equal(logs[0].reason, '把写错的标题和正文改好')
    assert.notEqual(logs[0].before.sha256, logs[0].after.sha256)
    // 幂等重放：不再改文件、不再长日志，返回同一记录。
    const replay = editCard(root, 'card-a', { title: '不该生效' }, { requestId: 'req-edit-a', now: t0(9) })
    assert.equal(replay.replay, true); assert.equal(replay.record.id, r.record.id)
    assert.equal(fs.readFileSync(aFile, 'utf8'), nowA); assert.equal(listMaintenance(root, { cardId: 'card-a' }).length, 1)
    // 同一个 requestId 不能挪给别的动作或别的卡。
    code(() => archiveCard(root, 'card-a', { reason: 'x', requestId: 'req-edit-a' }), 'REQUEST_CONFLICT', '同 id 不同动作')
    code(() => editCard(root, 'know-k', { title: 'x' }, { requestId: 'req-edit-a' }), 'REQUEST_CONFLICT', '同 id 不同卡')
    // 知识卡可维护专属字段，且保真不动锚点专属字段。
    const rk = editCard(root, 'know-k', {
      title: '新知识', body: '新的可照做规则。', weight: 3, tone: '', clues: ['线索甲'],
      section: '新分区', tag: '新标签', source: '实测日志', useWhen: '遇到同类情况', notWhen: '不适用边界',
    }, { reason: '补充适用边界', requestId: 'req-edit-k', now: t0(2) })
    assert.equal(rk.record.kind, 'knowledge')
    const pk = parseFrontmatter(fs.readFileSync(kFile, 'utf8'))
    assert.equal(pk.meta.title, '新知识'); assert.equal(pk.meta.tone, ''); assert.equal(pk.meta.section, '新分区')
    assert.equal(pk.meta.tag, '新标签'); assert.equal(pk.meta.source, '实测日志')
    assert.equal(pk.meta.useWhen, '遇到同类情况'); assert.equal(pk.meta.notWhen, '不适用边界')
    assert.equal(pk.meta.revision, 2); assert.equal(pk.body, '新的可照做规则。')
    assert.equal(origK.includes('旧知识'), true)
  } finally { clean(root) }
})

await ok('15.2 坏编辑全被挡住：不合法/不可编辑字段/越权豁免/过期修订，文件与日志纹丝不动', async () => {
  const root = freshRoot()
  try {
    const aFile = seed(root, { id: 'card-plain', title: '普通卡', weight: 3, topic: '工作' })
    const original = fs.readFileSync(aFile, 'utf8')
    const attempts = [
      [{ id: 'x' }, 'FIELD_NOT_EDITABLE'],
      [{ status: 'archived' }, 'FIELD_NOT_EDITABLE'],
      [{ exempt: 'promise' }, 'FIELD_NOT_EDITABLE'],
      [{ revision: 99 }, 'FIELD_NOT_EDITABLE'],
      [{ section: '锚点没有的分区' }, 'FIELD_NOT_EDITABLE'],
      [{}, 'NO_CHANGES'],
      [{ title: 123 }, 'BAD_FIELD'],
      [{ title: '   ' }, 'BAD_FIELD'],
      [{ body: '' }, 'BAD_FIELD'],
      [{ weight: 0 }, 'BAD_FIELD'],
      [{ weight: 2.5 }, 'BAD_FIELD'],
      [{ weight: '3' }, 'BAD_FIELD'],
      [{ weight: 5 }, 'EXEMPT_CHANGE_FORBIDDEN'],
      [{ topic: '关系' }, 'EXEMPT_CHANGE_FORBIDDEN'],
      [{ topic: '身份' }, 'EXEMPT_CHANGE_FORBIDDEN'],
      [{ tone: '邪魅一笑' }, 'BAD_FIELD'],
      [{ clues: ['x'.repeat(41)] }, 'BAD_FIELD'],
      [{ clues: 42 }, 'BAD_FIELD'],
      [{ scene: 'x'.repeat(801) }, 'BAD_FIELD'],
      [{ title: '看起来能改' }, 'REVISION_CONFLICT'],
    ]
    for (const [patch, expected] of attempts) {
      const opts = expected === 'REVISION_CONFLICT' ? { expectedRevision: 99 } : {}
      code(() => editCard(root, 'card-plain', patch, opts), expected, JSON.stringify(patch).slice(0, 60))
    }
    assert.equal(fs.readFileSync(aFile, 'utf8'), original)
    assert.equal(listMaintenance(root).length, 0)
    assert.equal(listCardHistory(root, 'card-plain').length, 0)
    code(() => editCard(root, 'no-such-card', { title: 'x' }), 'CARD_NOT_FOUND')
    assert.equal(listMaintenance(root).length, 0)
  } finally { clean(root) }
})

await ok('15.3 豁免卡是助手自己的豁免记忆：权重5/身份关系/显式豁免，对用户的编辑、归档、退役、恢复全只读', async () => {
  const root = freshRoot()
  try {
    const w5 = seed(root, { id: 'card-w5', title: '承诺', weight: 5, topic: '工作' })
    const rel = seed(root, { id: 'card-rel', title: '关系', weight: 4, topic: '关系' })
    const idn = seed(root, { id: 'card-idn', title: '名字', weight: 4, topic: '身份' })
    const listed = seed(root, { id: 'card-listed', title: '显式豁免', weight: 3, topic: '工作', extra: { exempt: 'promise' } })
    const archivedEx = seed(root, { id: 'card-ex-arch', title: '已归档的豁免', weight: 5, topic: '工作', status: 'archived' })
    const files = [w5, rel, idn, listed, archivedEx]
    const before = files.map((f) => fs.readFileSync(f, 'utf8'))
    for (const id of ['card-w5', 'card-rel', 'card-idn', 'card-listed']) {
      code(() => editCard(root, id, { title: '篡改' }), 'EXEMPT_READONLY', `${id} edit`)
      code(() => archiveCard(root, id, { reason: '整理' }), 'EXEMPT_READONLY', `${id} archive`)
      code(() => retireCard(root, id, { reason: '退役' }), 'EXEMPT_READONLY', `${id} retire`)
    }
    code(() => restoreCard(root, 'card-ex-arch', { reason: '想恢复' }), 'EXEMPT_READONLY')
    code(() => migrateCardSchema(root, { toVersion: 0 }), 'BAD_VERSION')
    assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), before)
    assert.equal(listMaintenance(root).length, 0)
    assert.equal(listCardHistory(root, 'card-w5').length, 0)
  } finally { clean(root) }
})

await ok('15.4 归档→恢复→退役状态机；保留正文/标题/权重，派生索引与权重账只算在役卡', async () => {
  const root = freshRoot()
  try {
    const aFile = seed(root, { id: 'card-arc', title: '旧卡甲', body: '正文不变', weight: 4, topic: '日常' })
    const bFile = seed(root, { id: 'card-succ', title: '新卡乙', body: '替代它的新卡', weight: 3, topic: '日常' })
    const orig = fs.readFileSync(aFile, 'utf8')
    const a1 = archiveCard(root, 'card-arc', { reason: '过时了', requestId: 'req-arc-1', batchId: 'batch-test', now: t0(10) })
    assert.equal(a1.record.action, 'archive'); assert.equal(a1.card.status, 'archived'); assert.equal(a1.card.revision, 2)
    assert.equal(a1.card.meta.statusReason, '过时了'); assert.match(a1.card.meta.statusAt, /^2026-12-27T10:10:00[+-]\d{2}:\d{2}$/)
    assert.equal(a1.card.body, parseFrontmatter(orig).body)
    assert.equal(a1.card.meta.title, '旧卡甲'); assert.equal(a1.card.meta.weight, 4)
    assert.equal(listAllCards(root, { status: 'archived' }).some((c) => c.id === 'card-arc'), true)
    assert.equal(listAllCards(root, { status: 'active' }).some((c) => c.id === 'card-arc'), false)
    // 派生账：归档卡退出索引线索与活跃权重账。
    const weights = JSON.parse(fs.readFileSync(resolveInRoot(root, PATHS.weights), 'utf8'))
    assert.deepEqual(weights.cards.map((c) => c.id), ['card-succ'])
    const cues = JSON.parse(fs.readFileSync(resolveInRoot(root, PATHS.cues), 'utf8'))
    assert.equal(Object.values(cues.map).some((ids) => ids.includes('card-arc')), false)
    assert.equal(Object.values(cues.map).some((ids) => ids.includes('card-succ')), true)
    // 幂等重放不涨修订不再记一笔。
    const replay = archiveCard(root, 'card-arc', { reason: '过时了', requestId: 'req-arc-1', now: t0(11) })
    assert.equal(replay.replay, true); assert.equal(replay.record.id, a1.record.id)
    assert.equal(parseFrontmatter(fs.readFileSync(aFile, 'utf8')).meta.revision, 2)
    code(() => archiveCard(root, 'card-arc', { reason: '再归档', requestId: 'req-arc-2' }), 'NOT_ACTIVE')
    // 恢复：回在役、去掉归档痕迹、正文原封不动；修订继续向前不退回。
    const rs = restoreCard(root, 'card-arc', { reason: '发现还需要它', requestId: 'req-res-1', now: t0(12) })
    assert.equal(rs.card.status, 'active'); assert.equal(rs.card.revision, 3)
    assert.equal(rs.card.meta.statusReason, undefined); assert.equal(rs.card.meta.statusAt, undefined); assert.equal(rs.card.body, parseFrontmatter(orig).body)
    assert.equal(listAllCards(root, { status: 'active' }).length, 2)
    code(() => restoreCard(root, 'card-arc', { reason: '再恢复', requestId: 'req-res-2' }), 'NOT_ARCHIVED')
    // 退役：必须写原因，可指向在役的替代卡。
    code(() => retireCard(root, 'card-arc', { reason: '' }), 'BAD_FIELD')
    code(() => retireCard(root, 'card-arc', { reason: '被替代', supersededBy: 'card-arc' }), 'BAD_FIELD')
    code(() => retireCard(root, 'card-arc', { reason: '被替代', supersededBy: 'no-such' }), 'CARD_NOT_FOUND')
    const rt = retireCard(root, 'card-arc', { reason: '新卡已完全替代', supersededBy: 'card-succ', requestId: 'req-ret-1', now: t0(13) })
    assert.equal(rt.card.status, 'retired'); assert.equal(rt.card.meta.supersededBy, 'card-succ')
    assert.equal(rt.card.meta.statusReason, '新卡已完全替代'); assert.equal(rt.card.revision, 4)
    code(() => restoreCard(root, 'card-arc', { reason: '想直接恢复退役卡' }), 'RETIRED_NOT_RESTORABLE')
    code(() => archiveCard(root, 'card-arc', { reason: '退役后再归档' }), 'NOT_ACTIVE')
    const logs = listMaintenance(root, { cardId: 'card-arc' })
    assert.deepEqual(logs.map((r) => r.action), ['archive', 'restore', 'retire'])
    assert.deepEqual(listCardHistory(root, 'card-arc').map((h) => h.action), ['archive', 'restore', 'retire'])
    // 另一张真正在役的卡不受牵连。
    assert.equal(parseFrontmatter(fs.readFileSync(bFile, 'utf8')).meta.status, 'active')
  } finally { clean(root) }
})

await ok('15.5 单卡回退：原文还原、后续冲突需明示 allowOverwrite、幂等、账目留痕', async () => {
  const root = freshRoot()
  try {
    const f = seed(root, { id: 'card-rb', title: '原标题', body: '原正文' })
    const orig = fs.readFileSync(f, 'utf8')
    const e1 = editCard(root, 'card-rb', { title: '第一改' }, { reason: '第一次', requestId: 'req-e1', now: t0(20) })
    const e2 = editCard(root, 'card-rb', { title: '第二改' }, { reason: '第二次', requestId: 'req-e2', now: t0(21) })
    const err = code(() => rollbackMaintenance(root, { logId: e1.record.id, reason: '回到最初', requestId: 'req-rb-1', now: t0(22) }), 'ROLLBACK_CONFLICT')
    assert.match(err.message, /又被改动过/)
    assert.equal(parseFrontmatter(fs.readFileSync(f, 'utf8')).meta.title, '第二改', '冲突时文件必须原样不动')
    assert.equal(listMaintenance(root, { cardId: 'card-rb' }).length, 2)
    // 先精确回退最近一次（当前=第二次之后，安全）→第一改。
    const rb1 = rollbackMaintenance(root, { logId: e2.record.id, reason: '第二次改坏了', requestId: 'req-rb-2', now: t0(23) })
    assert.equal(rb1.record.action, 'rollback'); assert.equal(rb1.record.rollbackOf, e2.record.id)
    assert.equal(parseFrontmatter(fs.readFileSync(f, 'utf8')).meta.title, '第一改')
    assert.equal(rb1.record.after.sha256, e1.record.after.sha256)
    // 同一 requestId 重放不再写。
    const again = rollbackMaintenance(root, { logId: e2.record.id, reason: '第二次改坏了', requestId: 'req-rb-2', now: t0(24) })
    assert.equal(again.replay, true); assert.equal(again.record.id, rb1.record.id)
    // 再往前回第一改：当前正文=e1.after，匹配，允许。
    const rb2 = rollbackMaintenance(root, { logId: e1.record.id, reason: '干脆回到最初', requestId: 'req-rb-3', now: t0(25) })
    assert.equal(parseFrontmatter(fs.readFileSync(f, 'utf8')).meta.revision, 1)
    assert.equal(rb2.record.after.sha256, e1.record.before.sha256)
    assert.equal(parseFrontmatter(fs.readFileSync(f, 'utf8')).meta.title, '原标题')
    // 强制覆盖：明明后来被改过，owner确认 allowOverwrite 才可回指定版本；正文回到目标，日志诚实记下。
    editCard(root, 'card-rb', { title: '第三次改' }, { reason: '又改', requestId: 'req-e3', now: t0(26) })
    const rb3 = rollbackMaintenance(root, { logId: e2.record.id, reason: '确认丢弃第三次改，回第一改', requestId: 'req-rb-4', allowOverwrite: true, now: t0(27) })
    assert.equal(rb3.record.allowOverwrite, true)
    assert.equal(parseFrontmatter(fs.readFileSync(f, 'utf8')).meta.title, '第一改')
    assert.equal(parseFrontmatter(fs.readFileSync(f, 'utf8')).meta.revision, 2)
    assert.ok(fs.readFileSync(f, 'utf8') !== orig)
    code(() => rollbackMaintenance(root, { logId: 'no-such-log', reason: 'x' }), 'LOG_NOT_FOUND')
    assert.deepEqual(listCardHistory(root, 'card-rb').map((h) => h.action), ['edit', 'edit', 'rollback', 'rollback', 'edit', 'rollback'])
  } finally { clean(root) }
})

await ok('15.6 整批回退：同一批的普通卡一起回退；有后续改动整批拒写，不静默覆盖', async () => {
  const root = freshRoot()
  try {
    for (const id of ['card-b1', 'card-b2', 'card-b3']) seed(root, { id, title: `标题-${id}`, body: `正文-${id}` })
    archiveCard(root, 'card-b1', { reason: '批量归档', batchId: 'batch-A', requestId: 'ba-1', now: t0(30) })
    archiveCard(root, 'card-b2', { reason: '批量归档', batchId: 'batch-A', requestId: 'ba-2', now: t0(31) })
    const out = rollbackBatch(root, { batchId: 'batch-A', requestId: 'req-batch-rb', reason: '整批点错了', now: t0(32) })
    assert.equal(out.ok, true); assert.equal(out.conflicts.length, 0); assert.equal(out.rolledBack.length, 2)
    assert.deepEqual(listAllCards(root, { status: 'active' }).map((c) => c.id).sort(), ['card-b1', 'card-b2', 'card-b3'])
    assert.equal(listAllCards(root, { status: 'archived' }).length, 0)
    // 另一批里 b3 归档后又被手动恢复（于是偏离该批 after 状态），b1 仍保持该批 after：默认整批拒绝、一张也不动。
    archiveCard(root, 'card-b1', { reason: '二批', batchId: 'batch-B', requestId: 'bb-1', now: t0(33) })
    archiveCard(root, 'card-b3', { reason: '二批', batchId: 'batch-B', requestId: 'bb-3', now: t0(34) })
    restoreCard(root, 'card-b3', { reason: '单独先恢复了', requestId: 'bb-restore', now: t0(35) })
    const blocked = rollbackBatch(root, { batchId: 'batch-B', requestId: 'req-bb-blocked', now: t0(36) })
    assert.equal(blocked.ok, false); assert.equal(blocked.code, 'ROLLBACK_CONFLICT')
    assert.deepEqual(blocked.conflicts, ['card-b3']); assert.equal(blocked.rolledBack.length, 0)
    assert.equal(listAllCards(root, { status: 'archived' }).map((c) => c.id).join(','), 'card-b1')
    // 明确允许部分回退，才只回退没有冲突的 b1，b3 留给用户自己处理。
    const partial = rollbackBatch(root, { batchId: 'batch-B', requestId: 'req-bb-partial', allowPartial: true, now: t0(37) })
    assert.equal(partial.ok, false); assert.deepEqual(partial.conflicts, ['card-b3']); assert.equal(partial.rolledBack.length, 1)
    assert.equal(listAllCards(root, { status: 'active' }).some((c) => c.id === 'card-b1'), true)
    assert.equal(listAllCards(root, { status: 'active' }).some((c) => c.id === 'card-b3'), true)
    code(() => rollbackBatch(root, { batchId: 'batch-nope' }), 'LOG_NOT_FOUND')
  } finally { clean(root) }
})

await ok('15.7 结构升级：可预演、只补 schema 版本、内容保真、豁免卡随包升级但仍不可内容维护', async () => {
  const root = freshRoot()
  try {
    const aFile = seed(root, { id: 'card-old-a', title: '普通老卡', body: '正文有保留价值。', weight: 4, topic: '日常', extra: { legacyField: '旧格式字段保留' } })
    const xFile = seed(root, { id: 'card-old-w5', title: '豁免老卡', body: '这是助手自己的豁免记忆正文。', weight: 5, topic: '工作' })
    const yFile = seed(root, { id: 'card-old-rel', title: '关系老卡', body: '关系主题自动豁免。', weight: 4, topic: '关系' })
    const files = [aFile, xFile, yFile]
    const before = files.map((f) => fs.readFileSync(f, 'utf8'))
    const dry = migrateCardSchema(root, { toVersion: 1, dryRun: true, now: t0(40) })
    assert.equal(dry.ok, true); assert.equal(dry.dryRun, true); assert.equal(dry.upgraded.length, 0)
    assert.deepEqual(dry.planned.map((p) => p.cardId).sort(), ['card-old-a', 'card-old-rel', 'card-old-w5'])
    assert.equal(new Set(dry.planned.map((p) => p.exempt)).size, 2)
    assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), before, '预演绝不改文件')
    assert.equal(listMigrations(root).length, 0)
    const mig = migrateCardSchema(root, { toVersion: 1, now: t0(41) })
    assert.equal(mig.upgraded.length, 3)
    for (const f of files) {
      const old = parseFrontmatter(before[files.indexOf(f)])
      const now = parseFrontmatter(fs.readFileSync(f, 'utf8'))
      assert.equal(now.meta.cardSchemaVersion, 1)
      assert.equal(now.body, old.body, '结构升级不能动正文')
      for (const k of ['id', 'kind', 'title', 'weight', 'tone', 'topic', 'exempt', 'status', 'revision', 'createdAt', 'updatedAt', 'legacyField']) {
        assert.deepEqual(now.meta[k], old.meta[k], `结构升级不能动 ${k}`)
      }
    }
    const migs = listMigrations(root)
    assert.equal(migs.length, 3)
    assert.deepEqual(migs.map((r) => r.action), ['schema-upgrade', 'schema-upgrade', 'schema-upgrade'])
    assert.equal(migs.find((r) => r.cardId === 'card-old-w5').exempt, true)
    assert.equal(migs.find((r) => r.cardId === 'card-old-a').exempt, false)
    assert.match(migs[0].reason, /只升级元数据格式，不改内容/)
    // 豁免卡升级前后都可查看；升级后仍不能被用户编辑/归档/退役。
    assert.equal(listAllCards(root, { status: 'active' }).length, 3)
    assert.equal(listCardHistory(root, 'card-old-w5').map((h) => h.action).join(','), 'schema-upgrade')
    code(() => editCard(root, 'card-old-w5', { title: '改一下' }), 'EXEMPT_READONLY', '升级过的豁免卡仍不可编辑')
    code(() => archiveCard(root, 'card-old-w5', { reason: '整理' }), 'EXEMPT_READONLY', '升级过的豁免卡仍不可归档')
    // 幂等：再跑一遍零张升级、零新日志。
    const again = migrateCardSchema(root, { toVersion: 1, now: t0(42) })
    assert.equal(again.upgraded.length, 0); assert.equal(listMigrations(root).length, 3)
    code(() => migrateCardSchema(root, { toVersion: 2 }), 'BAD_VERSION')
    // 结构升级不影响普通卡后续正常编辑，版本字段仍在。
    const ed = editCard(root, 'card-old-a', { title: '普通老卡·改好标题' }, { reason: '升级后修订', requestId: 'req-after-mig', now: t0(43) })
    assert.equal(ed.card.meta.cardSchemaVersion, 1); assert.equal(ed.card.revision, 2); assert.equal(ed.card.meta.legacyField, '旧格式字段保留')
  } finally { clean(root) }
})

await ok('15.8 HTTP 维护接口：同源写保护、编辑/归档/恢复/退役/回退/结构迁移走服务，错误返回可读原因', async () => {
  const root = freshRoot()
  try {
    seed(root, { id: 'card-api', title: '旧的接口标题', body: '接口测试正文。', extra: { customKeep: '原样保留' } })
    seed(root, { id: 'card-api-w5', title: '豁免的卡', body: '只读正文。', weight: 5 })
    const stamp = { value: t0(50) }
    const service = createMemoryService({
      baseCfg: { ...DEFAULT_CONFIG, root }, getCfg: () => ({ ...DEFAULT_CONFIG, root }),
      setCfg: () => {}, clock: () => new Date(stamp.value),
    })
    const call = async (method, apiPath, body, withHeaders = method === 'POST') => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
      req.method = method
      req.url = API_PREFIX + apiPath
      req.headers = { host: '127.0.0.1:61579', ...(withHeaders ? { origin: 'http://127.0.0.1:61579', 'x-yu-memory-ui': '1', 'content-type': 'application/json' } : {}) }
      const res = { statusCode: 0, headers: {}, writableEnded: false, setHeader(k, v) { this.headers[k.toLowerCase()] = v }, end(text) { this.body = text; this.writableEnded = true } }
      await handleMemoryApi(req, res, service)
      return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null }
    }
    const info0 = await call('GET', '/library/maintenance')
    assert.equal(info0.status, 200)
    assert.deepEqual(info0.json.data.counts, { active: 2, archived: 0, retired: 0 })
    assert.equal(info0.json.data.cards.find((c) => c.id === 'card-api').exempt, false)
    assert.equal(info0.json.data.cards.find((c) => c.id === 'card-api-w5').exempt, true)

    const csrf = await call('POST', '/library/card/edit', { cardId: 'card-api', title: '偷偷改' }, false)
    assert.equal(csrf.status, 403); assert.match(csrf.json.error, /本地页面请求标记/)
    const cross = await call('POST', '/library/card/nonexistent', {}, true)
    assert.equal(cross.status, 404)

    const edit1 = await call('POST', '/library/card/edit', { cardId: 'card-api', title: '接口改好的标题', body: '新正文。', weight: 4, clues: ['接口', '维护'], expectedRevision: 1, requestId: 'api-edit-1', reason: '修错标题' })
    assert.equal(edit1.status, 200)
    assert.equal(edit1.json.data.ok, true); assert.equal(edit1.json.data.replay, false)
    assert.equal(edit1.json.data.card.meta.title, '接口改好的标题')
    assert.equal(edit1.json.data.card.meta.customKeep, '原样保留')
    assert.equal(edit1.json.data.card.revision, 2)
    assert.match(edit1.json.data.message, /已保存/)
    const editReplay = await call('POST', '/library/card/edit', { cardId: 'card-api', title: '接口改好的标题', body: '新正文。', weight: 4, clues: ['接口', '维护'], expectedRevision: 1, requestId: 'api-edit-1', reason: '修错标题' })
    assert.equal(editReplay.json.data.replay, true); assert.equal(editReplay.json.data.record.id, edit1.json.data.record.id)
    const stale = await call('POST', '/library/card/edit', { cardId: 'card-api', title: '旧版本覆盖', expectedRevision: 1, requestId: 'api-edit-stale' })
    assert.equal(stale.status, 400); assert.match(stale.json.error, /刷新/)
    const exempt = await call('POST', '/library/card/edit', { cardId: 'card-api-w5', title: '想改' })
    assert.equal(exempt.status, 400); assert.match(exempt.json.error, /豁免|只读/)
    const got = await call('GET', '/library/card?id=card-api')
    assert.equal(got.json.data.card.title, '接口改好的标题')
    assert.equal(got.json.data.card.body, '新正文。')

    const archived = await call('POST', '/library/card/archive', { cardId: 'card-api', reason: '过时了，先下沉', requestId: 'api-archive-1' })
    assert.equal(archived.status, 200); assert.match(archived.json.data.message, /已归档/)
    let info = await call('GET', '/library/maintenance')
    assert.deepEqual(info.json.data.counts, { active: 1, archived: 1, retired: 0 })
    assert.equal((await call('GET', '/library/map')).json.data.cards.some((c) => c.id === 'card-api'), false, '归档后不在星图与默认目录')
    assert.equal((await call('GET', '/library/card?id=card-api')).status, 400, '归档卡不在只读在役详情里')
    const restored = await call('POST', '/library/card/restore', { cardId: 'card-api', reason: '还没过时，回来吧', requestId: 'api-restore-1' })
    assert.equal(restored.status, 200); assert.match(restored.json.data.message, /已恢复/)
    const retired = await call('POST', '/library/card/retire', { cardId: 'card-api', reason: '被新卡取代', requestId: 'api-retire-1' })
    assert.equal(retired.status, 200); assert.match(retired.json.data.message, /已退役/)
    info = await call('GET', '/library/maintenance?cardId=card-api')
    assert.deepEqual(info.json.data.counts, { active: 1, archived: 0, retired: 1 })
    assert.ok(info.json.data.logs.every((r) => r.cardId === 'card-api'))
    assert.ok(info.json.data.history.length >= 4)
    const logId = edit1.json.data.record.id
    const rbBlocked = await call('POST', '/library/card/rollback', { logId, reason: '回到改标题前', requestId: 'api-rb-blocked' })
    assert.equal(rbBlocked.status, 400); assert.match(rbBlocked.json.error, /又被改动|不覆盖/)
    const rb = await call('POST', '/library/card/rollback', { logId, reason: '确认回到改标题前', requestId: 'api-rb-1', allowOverwrite: true })
    assert.equal(rb.status, 200); assert.match(rb.json.data.message, /已回退/)
    assert.equal(rb.json.data.card.meta.title, '旧的接口标题'); assert.equal(rb.json.data.card.status, 'active')

    const dry = await call('POST', '/library/migrate-schema', { toVersion: 1, dryRun: true })
    assert.equal(dry.status, 200); assert.equal(dry.json.data.planned.length, 2); assert.match(dry.json.data.message, /只预演/)
    const mig = await call('POST', '/library/migrate-schema', { toVersion: 1 })
    assert.equal(mig.status, 200); assert.equal(mig.json.data.upgraded.length, 2); assert.match(mig.json.data.message, /正文和语义字段未改/)
    const exemptRetire = await call('POST', '/library/card/retire', { cardId: 'card-api-w5', reason: '想退役' })
    assert.equal(exemptRetire.status, 400); assert.match(exemptRetire.json.error, /豁免|只读/)
    const noReason = await call('POST', '/library/card/retire', { cardId: 'card-api' })
    assert.equal(noReason.status, 400); assert.match(noReason.json.error, /原因/)
  } finally { clean(root) }
})

await ok('15.9 前端接线：图书馆旧卡维护账入口、卡片修订/归档/退役/回退表单都走服务接口', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../client.js'), 'utf8')
  // 图书馆工具栏上的入口；卡片详情把 notify/bump 传下来，维护账独立弹窗。
  assert.match(src, /id: 'ymc-library-maint', className: 'ymc-btn ymc-btn-secondary ymc-btn-small', onClick: \(\) => setMaintOpen\(true\)/)
  assert.match(src, /selectedId \? h\(CardDialog, \{ id: selectedId, version, notify, bump, onClose: \(\) => setSelectedId\(null\) \}\) : null/)
  assert.match(src, /maintOpen \? h\(MaintenanceCenter, \{ version, notify, bump, onClose: \(\) => setMaintOpen\(false\) \}\) : null/)
  assert.match(src, /function CardDialog\(\{ id, version, onClose, notify, bump \}\)/)
  assert.match(src, /function MaintenanceCenter\(\{ version, notify, bump, onClose \}\)/)
  // 卡片详情用实时修订号，不拿打开弹窗时的旧副本硬写。
  assert.match(src, /useResource\(id \? '\/library\/maintenance\?cardId=' \+ encodeURIComponent\(id\) \+ '&limit=80' : null, version\)/)
  assert.match(src, /const live = \(\(mt\.data && mt\.data\.cards\) \|\| \[\]\)\.find\(\(c\) => c\.id === id\) \|\| null/)
  assert.match(src, /expectedRevision: live\.revision, requestId: uiRequestId\(\)/)
  assert.match(src, /await api\('\/library\/card\/edit', payload\)/)
  assert.match(src, /r = await api\('\/library\/card\/' \+ type, body\)/)
  assert.match(src, /r = await api\('\/library\/card\/rollback', \{ logId: confirmAction\.log\.id, requestId: uiRequestId\(\), allowOverwrite: !!allowOverwrite/)
  assert.match(src, /if \(\(type === 'archive' \|\| type === 'retire'\) && !reason\.trim\(\)\)/)
  // 豁免只读是界面上的明示与硬分支，不是仅靠后端兜底。
  assert.match(src, /card\.exemptFlag\s*\?[\s\S]{0,260}这是助手自己的豁免记忆[\s\S]{0,220}不能修订、归档或退役/)
  assert.match(src, /: h\('div', \{ className: 'ymc-maint-actions' \},[\s\S]{0,240}h\(Btn, \{ kind: 'secondary', small: true, onClick: beginEdit \}, '修订'\)/)
  assert.equal((src.match(/\{ kind: 'secondary', small: true, onClick: beginEdit \}/g) || []).length, 1, '修订入口只在非豁免分支出现一次')
  assert.match(src, /!card\.exemptFlag && l\.before && l\.before\.historyFile \? h\(Btn, \{ small: true, kind: 'secondary', onClick: \(\) => ask\('rollback', l\) \}, '回退到此前'\) : null/)
  assert.match(src, /if \(c\.exempt\) action = h\(Tag, \{ tone: 'green' \}, '豁免只读'\)/)
  assert.match(src, /else if \(!canRollback\) action = h\(Tag, \{ tone: 'green' \}, '豁免卡只读'\)/)
  // 维护账覆盖归档夹/退役区、恢复、回退；不提供物理删除或直接改文件的按钮。
  assert.match(src, /归档夹与退役区（' \+ parked\.length \+ ' 张）/)
  assert.match(src, /canRollback = !c \|\| !c\.exempt/)
  assert.match(src, /await api\('\/library\/card\/restore', \{ cardId: c\.id, reason: why, requestId: uiRequestId\(\) \}\)/)
  for (const forbidden of ['/library/card/delete', '/library/card/remove', '/library/migrate-schema', '/maintenance-schema']) {
    assert.equal(src.includes(forbidden), false, '界面不应该暴露没有要求的物理删除/结构迁移入口：' + forbidden)
  }
  // 维护弹窗的样式随主面板 <style> 一起下发。
  for (const cls of ['.ymc-maint-box', '.ymc-maint-actions', '.ymc-maint-form', '.ymc-maint-loglist', '.ymc-maint-inline', '.ymc-form-error']) {
    assert.ok(src.includes(cls + '{'), '缺少样式 ' + cls)
  }
})

await ok('15.10 版本与说明：v0.25 已纳入测试脚本，规约写清新的只读红线', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8'))
  assert.equal(pkg.version, '0.25.1')
  assert.ok(pkg.scripts.test.includes('step15.cardmaintenance.test.mjs'))
  const readme = fs.readFileSync(path.resolve(import.meta.dirname, '../README.md'), 'utf8')
  assert.match(readme, /当前版本 \*\*0\.25\.1\*\*/)
  assert.match(readme, /v0\.25\.0 旧卡维护/)
  assert.match(readme, /豁免卡对用户永远只读/)
  const guide = fs.readFileSync(path.resolve(import.meta.dirname, '../docs/给AI的记忆核心使用规约.md'), 'utf8')
  assert.match(guide, /旧卡维护（v0\.25）/)
  assert.match(guide, /memory_archive|memory_retire|memory_restore|memory_rollback|维护接口/)
  assert.match(guide, /豁免.*只读|只读.*豁免/)
  assert.match(guide, /不能把.*归档.*退役.*隐身|归档不是删除/)
})

if (process.exitCode) process.exit(process.exitCode)
console.log(`\nstep15 通过 ${passed.length} 项`)

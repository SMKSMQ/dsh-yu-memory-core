// Step 20 MEM-1 最小元数据：旁挂只增账本、迁移、标注、软失效、归档/恢复、冲突留痕、时点视图。
// 真库一次都不写；全部在系统临时目录里的假库跑。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureRoot } from '../lib/boundary.js'
import {
  MEM_META_PATH, MemMetaError, DEFAULT_CONFIDENCE, SOURCE_LEVELS,
  readMemMetaRows, bootstrapMemMeta, annotateMemMeta, supersedeMemMeta,
  archiveMemMeta, restoreMemMeta, markConflict, resolveConflict,
  getMemMeta, listMemMeta, wasEffectiveAt, isCurrentAt, selectMemAt,
  publicMetaSummary, mintRequestId,
} from '../lib/mem-meta.js'

const log = (s) => console.log('  ok ' + s)
const roots = []
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-metameta-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
function putCard(root, id, {
  kind = 'anchor', title = id, body = '正文：' + id, topic = '测试', weight = 3,
  exempt = 'none', clues = ['测试'], eventId = 'evt-' + id, createdAt = '2026-12-30T00:00:00Z',
} = {}) {
  const dir = path.join(root, kind === 'knowledge' ? 'knowledge/entries' : 'anchors')
  fs.mkdirSync(dir, { recursive: true })
  const fm = [
    '---', `id: "${id}"`, `title: ${JSON.stringify(title)}`, `weight: ${weight}`,
    'tone: ""', `topic: ${JSON.stringify(topic)}`, 'scene: ""', 'section: ""', 'tag: ""',
    `clues: ${JSON.stringify(clues)}`, `eventId: ${JSON.stringify(eventId)}`,
    ...(createdAt === null ? [] : [`createdAt: ${JSON.stringify(createdAt)}`]),
    'status: active', `exempt: ${JSON.stringify(exempt)}`, 'supersedes: ""', 'supersededBy: ""',
    '---', '', body, '',
  ].join('\n')
  const abs = path.join(dir, id + '.md')
  fs.writeFileSync(abs, fm, 'utf8')
  return abs
}
function snapshot(root) {
  const out = {}
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) walk(abs)
      else out[path.relative(root, abs).replace(/\\/g, '/')] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
    }
  }
  walk(root)
  return out
}
function expectCode(fn, code) {
  assert.throws(fn, (e) => e instanceof MemMetaError && e.code === code, `应抛 ${code}`)
}

try {
  // ---------- 1) 迁移：只读 dry-run → apply → 再跑幂等；原卡一字节不动 ----------
  {
    const root = freshRoot('bootstrap')
    putCard(root, 'old-a', { body: '旧卡：工作日九点后不看工作消息。' })
    putCard(root, 'old-b', { body: '旧卡：周末下午在阳台看外面。' })
    putCard(root, 'know-a', { kind: 'knowledge', title: '知识：面包板端子互通', body: '横排五孔互通。' })
    putCard(root, 'exempt-a', { title: '豁免：不要拿等待说事', topic: '关系', exempt: 'promise', body: '这是助手的豁免记忆。' })
    putCard(root, 'no-date', { createdAt: null })
    const before = snapshot(root)
    assert.equal(fs.existsSync(path.join(root, MEM_META_PATH)), false)

    const dry = bootstrapMemMeta(root, { now: '2026-12-31T01:00:00Z', apply: false })
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.totalActive, 5)
    assert.equal(dry.exemptSkipped, 1)
    assert.equal(dry.toCreate, 4)
    assert.equal(dry.created, 0)
    assert.equal(fs.existsSync(path.join(root, MEM_META_PATH)), false)
    assert.deepEqual(snapshot(root), before)

    const applied = bootstrapMemMeta(root, { now: '2026-12-31T01:00:00Z', apply: true })
    assert.equal(applied.created, 4)
    assert.equal(applied.ledgerRowsBefore, 0)
    assert.equal(applied.storedAfter, 4)
    const rows = readMemMetaRows(root)
    assert.equal(rows.length, 4)
    assert.ok(rows.every((r) => r.version === 1 && r.meta.status === 'active' && r.meta.revision === 1
      && r.meta.sourceKind === 'legacy_unknown' && r.meta.sourceLevel === 2
      && r.meta.confidence === DEFAULT_CONFIDENCE.legacy_unknown
      && r.audit.op === 'bootstrap' && r.audit.requestId === null && r.audit.at === '2026-12-31T01:00:00.000Z'))
    assert.ok(rows.every((r) => !r.cardId.startsWith('exempt-')))
    const a = getMemMeta(root, 'old-a')
    assert.equal(a.stored, true)
    assert.equal(a.meta.status, 'active')
    assert.equal(a.meta.sourceEventId, 'evt-old-a')
    assert.equal(a.meta.recordedAt, '2026-12-30T00:00:00.000Z')
    assert.equal(getMemMeta(root, 'no-date').meta.recordedAt, null)
    assert.equal(getMemMeta(root, 'know-a').meta.kind, 'knowledge')
    const ex = getMemMeta(root, 'exempt-a')
    assert.equal(ex.stored, false)
    assert.equal(ex.meta.sourceKind, 'legacy_unknown')
    const listed = listMemMeta(root)
    assert.equal(listed.items.length, 5)
    assert.equal(listed.ledgerRows, 4)
    assert.deepEqual(listed.orphanRecords, [])

    const again = bootstrapMemMeta(root, { now: '2026-12-31T01:05:00Z', apply: true })
    assert.equal(again.toCreate, 0)
    assert.equal(again.alreadyPresent, 4)
    assert.equal(again.exemptSkipped, 1)
    assert.equal(again.created, 0)
    assert.equal(readMemMetaRows(root).length, 4)
    // 原卡（包括没写 meta 的豁免卡）一个字节都没改
    const after = snapshot(root)
    for (const k of Object.keys(before)) assert.equal(after[k], before[k], `${k} 被改了`)
    // 账本坏行要报错，不静默吞
    fs.appendFileSync(path.join(root, MEM_META_PATH), '{坏行\n', 'utf8')
    expectCode(() => readMemMetaRows(root), 'META_LEDGER_CORRUPT')
    log('迁移 dry-run/apply、豁免只读、无日期旧卡、幂等、原卡字节不变、坏账本检测')
  }

  // ---------- 2) 标注校验 + requestId 幂等重放/冲突 ----------
  {
    const root = freshRoot('annotate')
    putCard(root, 'c1')
    putCard(root, 'c2')
    putCard(root, 'ex1', { exempt: 'promise', topic: '关系' })
    bootstrapMemMeta(root, { now: '2026-12-31T01:00:00Z', apply: true })
    const t1 = '2026-12-31T01:30:00Z'
    const r = annotateMemMeta(root, 'c1', {
      sourceKind: 'user_explicit', sourceEventId: 'chat-2026-12-31-0910', sourceQuote: '我以后九点后不看工作消息了',
      recordedAt: t1, validFrom: t1, appliesWhen: '工作日晚上', confidence: 0.95,
    }, { now: t1, requestId: 'ann-1', actor: '助手', reason: '用户明确更正' })
    assert.equal(r.replay, false)
    assert.equal(r.record.sourceKind, 'user_explicit')
    assert.equal(r.record.sourceLevel, SOURCE_LEVELS.user_explicit)
    assert.equal(r.record.confidence, 0.95)
    assert.equal(r.record.appliesWhen, '工作日晚上')
    assert.equal(r.record.revision, 2)
    assert.equal(r.record.sourceQuote, '我以后九点后不看工作消息了')
    assert.equal(r.record.updatedAt, '2026-12-31T01:30:00.000Z')
    assert.equal(r.changes.sourceKind.from, 'legacy_unknown')
    assert.equal(r.changes.sourceKind.to, 'user_explicit')
    assert.equal(r.changes.confidence.to, 0.95)
    assert.equal(r.changes.supersedes, undefined)
    assert.equal(r.changes.supersededBy, undefined)
    const rowsAfter = readMemMetaRows(root)
    assert.equal(rowsAfter.length, 3)
    const audit = rowsAfter[rowsAfter.length - 1].audit
    assert.equal(audit.op, 'annotate')
    assert.equal(audit.requestId, 'ann-1')
    assert.equal(audit.fromRevision, 1)
    assert.equal(audit.toRevision, 2)
    assert.equal(audit.reason, '用户明确更正')

    // 同 requestId 重放：不再追加、不再 +1
    const replay = annotateMemMeta(root, 'c1', { sourceKind: 'user_explicit', confidence: 0.95 }, { now: '2026-12-31T02:00:00Z', requestId: 'ann-1' })
    assert.equal(replay.replay, true)
    assert.equal(replay.record.revision, 2)
    assert.equal(replay.record.confidence, 0.95)
    assert.equal(readMemMetaRows(root).length, 3)
    // 同 requestId 拿去另一次操作/另一张卡：拒绝
    expectCode(() => annotateMemMeta(root, 'c2', { confidence: 0.5 }, { now: t1, requestId: 'ann-1' }), 'REQUEST_CONFLICT')
    expectCode(() => annotateMemMeta(root, 'c1', { confidence: 0.5 }, { now: t1, requestId: 'ann-1' }), 'REQUEST_CONFLICT')
    // 改 sourceKind 未给 confidence：用该来源默认置信；sourceLevel 同步
    const r2 = annotateMemMeta(root, 'c2', { sourceKind: 'user_relay', sourceQuote: '他转述的', recordedAt: t1 }, { now: t1, requestId: 'ann-2' })
    assert.equal(r2.record.confidence, DEFAULT_CONFIDENCE.user_relay)
    assert.equal(r2.record.sourceLevel, 2)
    assert.equal(r2.record.revision, 2)
    // 各类拒绝
    expectCode(() => annotateMemMeta(root, 'c1', {}, { now: t1 }), 'EMPTY_PATCH')
    expectCode(() => annotateMemMeta(root, 'c1', { status: 'superseded' }, { now: t1 }), 'FIELD_NOT_ANNOTATABLE')
    expectCode(() => annotateMemMeta(root, 'c1', { weight: 1 }, { now: t1 }), 'FIELD_NOT_ANNOTATABLE')
    expectCode(() => annotateMemMeta(root, 'c1', { sourceKind: 'rumor' }, { now: t1 }), 'BAD_SOURCE_KIND')
    expectCode(() => annotateMemMeta(root, 'c1', { confidence: 1.2 }, { now: t1 }), 'BAD_CONFIDENCE')
    expectCode(() => annotateMemMeta(root, 'c1', { validFrom: '2026-12-31T03:00:00Z', validTo: '2026-12-31T03:00:00Z' }, { now: t1 }), 'BAD_VALIDITY')
    expectCode(() => annotateMemMeta(root, 'c1', { recordedAt: 'not-a-date' }, { now: t1 }), 'BAD_TIME')
    expectCode(() => annotateMemMeta(root, 'missing', { confidence: 0.5 }, { now: t1 }), 'CARD_NOT_FOUND')
    expectCode(() => annotateMemMeta(root, 'ex1', { confidence: 0.5 }, { now: t1 }), 'EXEMPT_READONLY')

    // 非经 bootstrap 的卡也能直接 annotate：从默认 legacy 起跳 revision 1
    putCard(root, 'raw')
    const raw = annotateMemMeta(root, 'raw', { sourceKind: 'assistant_inference' }, { now: t1, requestId: 'ann-raw' })
    assert.equal(raw.record.revision, 1)
    assert.equal(raw.record.confidence, DEFAULT_CONFIDENCE.assistant_inference)
    assert.equal(getMemMeta(root, 'raw').stored, true)
    log('标注字段/置信/来源默认值、审计 changes、requestId 重放与撞车、豁免只读、各类校验拒绝')
  }

  // ---------- 3) 取代：信任级/外部拒绝/生效时间/历史 asOf/账本只增 ----------
  {
    const root = freshRoot('supersede')
    putCard(root, 'old', { body: '旧事实：每晚九点后不看工作消息。' })
    putCard(root, 'new', { body: '新事实：上线周周三前可以晚看；日常还是九点后不看。' })
    putCard(root, 'third')
    putCard(root, 'cyc-a')
    putCard(root, 'cyc-b')
    bootstrapMemMeta(root, { now: '2026-12-30T12:00:00Z', apply: true })
    const before = snapshot(root)
    const t1 = '2026-12-31T01:00:00.000Z'
    const t2 = '2026-12-31T06:00:00.000Z'
    const tMid = '2026-12-31T03:00:00.000Z'
    const t3 = '2026-12-31T09:00:00.000Z'
    annotateMemMeta(root, 'old', { sourceKind: 'user_explicit', sourceQuote: '我晚上九点后就不看工作消息了', recordedAt: t1, validFrom: t1, confidence: 0.95 }, { now: t1, requestId: 'old-exp' })

    // 新卡只有旧卡迁移级（legacy_unknown=2）低于旧卡 user_explicit=3：不能压
    expectCode(() => supersedeMemMeta(root, { oldCardId: 'old', newCardId: 'new', now: t2, requestId: 's-low' }), 'LOW_TRUST')
    assert.equal(readMemMetaRows(root).some((r) => r.audit.op === 'supersede'), false)
    // 助手推断级也不能压；外部只作参考直接拒绝入事实级
    annotateMemMeta(root, 'new', { sourceKind: 'assistant_inference', recordedAt: t2 }, { now: t2, requestId: 'new-inf' })
    expectCode(() => supersedeMemMeta(root, { oldCardId: 'old', newCardId: 'new', now: t2 }), 'LOW_TRUST')
    annotateMemMeta(root, 'new', { sourceKind: 'external', recordedAt: t2 }, { now: t2, requestId: 'new-ext' })
    expectCode(() => supersedeMemMeta(root, { oldCardId: 'old', newCardId: 'new', now: t2 }), 'EXTERNAL_NOT_FACT')

    // 新卡是用户亲口明确更正（晚些时候说的），validFrom 生效时间给到上午
    annotateMemMeta(root, 'new', {
      sourceKind: 'user_explicit', sourceQuote: '准确说是上线周周三前例外，平时还是九点后不看', recordedAt: t3, validFrom: tMid, confidence: 0.95,
    }, { now: t3, requestId: 'new-exp' })
    expectCode(() => supersedeMemMeta(root, { oldCardId: 'new', newCardId: 'new', now: t3 }), 'SELF_SUPERSEDE')
    const sup = supersedeMemMeta(root, { oldCardId: 'old', newCardId: 'new', now: t3, reason: '用户亲口更正：上线周例外需要并入', requestId: 'sup-1' })
    assert.equal(sup.replay, false)
    assert.equal(sup.old.status, 'superseded')
    assert.equal(sup.old.supersededBy, 'new')
    assert.equal(sup.old.validTo, tMid)
    assert.equal(sup.old.validFrom, t1)
    assert.equal(sup.new.status, 'active')
    assert.equal(sup.new.supersededBy, null)
    assert.equal(sup.new.validFrom, tMid)
    assert.deepEqual(sup.new.supersedes, ['old'])
    const rows = readMemMetaRows(root)
    const supRows = rows.filter((r) => r.audit.op === 'supersede')
    assert.equal(supRows.length, 2)
    assert.ok(supRows.every((r) => r.audit.requestId === 'sup-1' && r.audit.at === '2026-12-31T09:00:00.000Z' && r.audit.reason.includes('上线周')))
    assert.equal(supRows.find((r) => r.cardId === 'old').audit.counterpartCardId, 'new')
    assert.equal(supRows.find((r) => r.cardId === 'old').audit.changes.status.to, 'superseded')
    assert.equal(supRows.find((r) => r.cardId === 'new').audit.changes.supersedes.to[0], 'old')
    // 原卡仍一字节没动，旧记录仍在账本里只增
    const after = snapshot(root)
    for (const k of Object.keys(before)) if (!k.startsWith('meta/')) assert.equal(after[k], before[k], `${k} 被改了`)
    const rowsBeforeReplay = rows.length
    const supReplay = supersedeMemMeta(root, { oldCardId: 'old', newCardId: 'new', now: '2026-12-31T10:00:00Z', requestId: 'sup-1' })
    assert.equal(supReplay.replay, true)
    assert.equal(supReplay.old.status, 'superseded')
    assert.equal(readMemMetaRows(root).length, rowsBeforeReplay)
    // 再取代一次没有幂等键的：旧卡已经 superseded
    expectCode(() => supersedeMemMeta(root, { oldCardId: 'old', newCardId: 'third', now: t3 }), 'OLD_NOT_ACTIVE')
    expectCode(() => supersedeMemMeta(root, { oldCardId: 'third', newCardId: 'old', now: t3 }), 'NEW_NOT_ACTIVE')

    // 时点视图：t1 前旧卡未生效；tMid 前只有旧；tMid..现在 只有新；tMid 当时旧卡已截止、新卡已生效
    const snap = listMemMeta(root).items
    const idsAt = (t) => selectMemAt(snap, t).map((it) => it.card.id).sort()
    assert.deepEqual(idsAt('2026-12-31T00:00:00Z').includes('old'), false)
    assert.equal(idsAt('2026-12-31T02:00:00Z').includes('old'), true)
    assert.equal(idsAt('2026-12-31T02:00:00Z').includes('new'), false)
    assert.equal(idsAt(t3).includes('old'), false)
    assert.equal(idsAt(t3).includes('new'), true)
    assert.equal(wasEffectiveAt(sup.old, tMid), false)
    assert.equal(wasEffectiveAt(sup.old, '2026-12-31T02:59:59Z'), true)
    assert.equal(isCurrentAt(sup.old, t3), false)
    assert.equal(isCurrentAt(sup.new, t3), true)
    assert.equal(isCurrentAt(sup.new, '2026-12-31T02:00:00Z'), false)

    // 两卡互相取代：已被取代的不能拿来当新卡
    const ta = '2026-12-31T01:00:00Z'
    annotateMemMeta(root, 'cyc-a', { sourceKind: 'user_explicit', recordedAt: ta, validFrom: ta, confidence: 1 }, { now: ta, requestId: 'ca-exp' })
    annotateMemMeta(root, 'cyc-b', { sourceKind: 'user_explicit', recordedAt: ta, validFrom: ta, confidence: 1 }, { now: ta, requestId: 'cb-exp' })
    supersedeMemMeta(root, { oldCardId: 'cyc-a', newCardId: 'cyc-b', now: '2026-12-31T02:00:00Z', requestId: 'cyc-s1' })
    expectCode(() => supersedeMemMeta(root, { oldCardId: 'cyc-b', newCardId: 'cyc-a', now: '2026-12-31T03:00:00Z' }), 'NEW_NOT_ACTIVE')
    log('取代低可信拒绝/外部拒绝/亲口更正写入、成对审计、历史 asOf 与当前视图、幂等重放、互压拒绝、原卡不变')
  }

  // ---------- 4) 归档/恢复/冲突留痕 ----------
  {
    const root = freshRoot('archive')
    putCard(root, 'a1')
    putCard(root, 'a2')
    putCard(root, 'k1', { kind: 'knowledge' })
    putCard(root, 'ex', { exempt: 'promise', topic: '承诺' })
    bootstrapMemMeta(root, { now: '2026-12-31T01:00:00Z', apply: true })
    const t1 = '2026-12-31T02:00:00.000Z'
    const t2 = '2026-12-31T03:00:00.000Z'
    const t3 = '2026-12-31T04:00:00.000Z'

    // 冲突只留痕不改状态
    const cf = markConflict(root, 'a1', { withCardId: 'k1', note: '两卡对同一习惯说法不同，待复核', reason: '不自动覆盖', now: t1, requestId: 'cf-1' })
    assert.equal(cf.record.status, 'active')
    assert.deepEqual(cf.record.conflictsWith, ['k1'])
    assert.equal(cf.record.conflictNote, '两卡对同一习惯说法不同，待复核')
    assert.equal(cf.record.sourceKind, 'legacy_unknown')
    const cfReplay = markConflict(root, 'a1', { withCardId: 'k1', now: t2, requestId: 'cf-1' })
    assert.equal(cfReplay.replay, true)
    assert.equal(cfReplay.record.conflictsWith[0], 'k1')
    const rowsBefore = readMemMetaRows(root).length
    expectCode(() => markConflict(root, 'a1', { now: t2 }), 'EMPTY_CONFLICT')
    expectCode(() => markConflict(root, 'a1', { withCardId: 'a1', now: t2 }), 'SELF_CONFLICT')
    expectCode(() => markConflict(root, 'a1', { withCardId: 'missing', now: t2 }), 'CARD_NOT_FOUND')
    expectCode(() => markConflict(root, 'ex', { note: 'x', now: t2 }), 'EXEMPT_READONLY')
    assert.equal(readMemMetaRows(root).length, rowsBefore)
    const resolved = resolveConflict(root, 'a1', { now: t2, requestId: 'rc-1' })
    assert.deepEqual(resolved.record.conflictsWith, [])
    assert.equal(resolved.record.conflictNote, null)
    assert.equal(resolved.record.status, 'active')
    assert.equal(resolveConflict(root, 'a1', { now: t3, requestId: 'rc-1' }).replay, true)
    // 第二个只靠 note 的冲突留痕
    const cf2 = markConflict(root, 'a2', { note: '与新收到的说法可能不一致', now: t2, requestId: 'cf-2' })
    assert.equal(cf2.record.conflictsWith.length, 0)
    assert.equal(cf2.record.conflictNote, '与新收到的说法可能不一致')

    // 归档 → 当前查不到、历史当时仍可查到 → 恢复
    const arch = archiveMemMeta(root, 'a2', { now: t2, reason: '暂时不再使用', requestId: 'arch-1', actor: '助手' })
    assert.equal(arch.record.status, 'archived')
    assert.equal(arch.record.validTo, t2)
    assert.equal(arch.record.conflictsWith.length, 0)
    assert.equal(isCurrentAt(arch.record, t3), false)
    const items = listMemMeta(root).items
    assert.equal(selectMemAt(items, t3).some((it) => it.card.id === 'a2'), false)
    assert.equal(selectMemAt(items, '2026-12-31T02:30:00Z').some((it) => it.card.id === 'a2'), true)
    assert.equal(archiveMemMeta(root, 'a2', { now: t3, requestId: 'arch-1' }).replay, true)
    expectCode(() => archiveMemMeta(root, 'a2', { now: t3 }), 'META_NOT_ACTIVE')
    expectCode(() => archiveMemMeta(root, 'ex', { now: t3 }), 'EXEMPT_READONLY')
    const rest = restoreMemMeta(root, 'a2', { now: t3, reason: '重新启用', requestId: 'rest-1' })
    assert.equal(rest.record.status, 'active')
    assert.equal(rest.record.validTo, null)
    assert.equal(isCurrentAt(rest.record, t3), true)
    expectCode(() => restoreMemMeta(root, 'a2', { now: t3 }), 'ALREADY_ACTIVE')
    putCard(root, 'late')
    expectCode(() => restoreMemMeta(root, 'late', { now: t3 }), 'NO_META_RECORD')
    // 已被取代的不能直接 restore
    annotateMemMeta(root, 'a1', { sourceKind: 'user_explicit', confidence: 1, recordedAt: t1, validFrom: t1 }, { now: t1, requestId: 'a1-exp' })
    annotateMemMeta(root, 'k1', { sourceKind: 'user_explicit', confidence: 1, recordedAt: t1, validFrom: t1 }, { now: t1, requestId: 'k1-exp' })
    supersedeMemMeta(root, { oldCardId: 'a1', newCardId: 'k1', now: t2, requestId: 'sup-a1' })
    expectCode(() => restoreMemMeta(root, 'a1', { now: t3 }), 'CANNOT_RESTORE_SUPERSEDED')
    expectCode(() => markConflict(root, 'a1', { note: '已经失效的卡只读', now: t3 }), 'META_NOT_ACTIVE')
    log('冲突只留痕不改状态/重放/拒绝、归档与恢复、历史时点仍可查、已取代不可直接恢复')
  }

  // ---------- 5) 账本孤儿与辅助 ----------
  {
    const root = freshRoot('misc')
    putCard(root, 'm1')
    bootstrapMemMeta(root, { now: '2026-12-31T01:00:00Z', apply: true })
    const s = publicMetaSummary(getMemMeta(root, 'm1').meta)
    assert.equal(s.cardId, 'm1')
    assert.equal(s.sourceLabel, '旧卡迁入·来源未单独登记')
    assert.equal(typeof s.sourceLevel, 'number')
    // 卡文件被外部删掉（模拟旧卡退役/被挪走），账本历史仍在，列出孤儿
    fs.unlinkSync(path.join(root, 'anchors', 'm1.md'))
    const listed = listMemMeta(root)
    assert.equal(listed.items.length, 0)
    assert.deepEqual(listed.orphanRecords, ['m1'])
    const reqId = mintRequestId('t')
    assert.match(reqId, /^t-[0-9a-f]{12}$/)
    log('公开摘要、孤儿账本识别、requestId 生成')
  }

  console.log('Step 20 OK: MEM-1 最小元数据临时库测试全过。')
} finally {
  for (const root of roots) {
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

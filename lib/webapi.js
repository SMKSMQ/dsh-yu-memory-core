// 记忆核心前端 · 同源本地 HTTP API。
// 只挂在当前 DSH 的 webServer 上，由 DSH 自带的路由鉴权保护；没有独立端口，不复制登录态。
// 写动作全部走现有记忆核心函数（外加人工丢弃候选），并复用插件 apply 里同一个 cfg 闭包。

import { randomUUID } from 'node:crypto'
import {
  effectiveConfig, setConfigOverride, unsetConfigOverride, resetConfigOverrides,
} from './configpanel.js'
import {
  readLibrary, readLibraryOverview, readLibraryCard, readLibraryMap, readInbox, readPending, readSettings, readStatus, dryRunRecall, errorText,
} from './studio.js'
import { promoteCandidate, dismissCandidate } from './consolidate.js'
import {
  addPending, listAllPending, closePending, updatePending, markPendingReminded, voidPending,
} from './pending.js'
import {
  rebuildIndex, backupStore, listBackups, verifyBackup, restoreBackup,
} from './maintain.js'
import { screenNow } from './routine.js'
import { appendAutoEvent } from './events.js'
import {
  CARD_SCHEMA_VERSION, editCard, archiveCard, retireCard, restoreCard,
  rollbackMaintenance, rollbackBatch, migrateCardSchema,
  listMaintenance, listAllCards, listCardHistory, listMigrations,
} from './cards.js'
import { loadCards } from './retrieve.js'
import { getSessionMode, setSessionMode, normalizeActiveMode, DEFAULT_MODE, modeLabel } from './mode-state.js'
import { readModeContext, modeAllowsBucket } from './mode-read.js'
import { stageStyleVersion, setStyleStatus, styleTargetAllowed } from './mode-style.js'
import {
  stageNoteStyle, setNoteStyleStatus, noteStyleReport, decorateJournalDay,
  readNoteStyleRows, foldNoteStyleRows,
} from './note-style.js'
import { listJournalDays, readJournal } from './capture.js'

export const API_PREFIX = '/yu-memory-api'

function listOf(value) {
  if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean)
  if (typeof value === 'string') return value.split(/[,，、\n]+/).map((x) => x.trim()).filter(Boolean)
  return []
}

function textOf(value, max = 100000) {
  return String(value ?? '').slice(0, max)
}

export function createMemoryService({ baseCfg, getCfg, setCfg, getLive, getEvents, getStartup, recordEvent, clock = () => new Date() }) {
  const root = () => getCfg().root
  const cfg = () => getCfg()
  const withMode = (q = {}) => {
    const out = { ...q }
    if (out.mode !== undefined && out.mode !== null && out.mode !== '' && !['companion', 'work'].includes(String(out.mode))) {
      throw new Error('模式不合法：只接受 companion 或 work，不会退回无模式全量读取。')
    }
    if (!out.mode && out.sessionId) {
      const sm = getSessionMode(root(), String(out.sessionId))
      out.mode = sm ? sm.mode : DEFAULT_MODE
    }
    return out
  }
  const emit = (ev) => {
    try {
      if (typeof recordEvent === 'function') recordEvent(ev)
      else appendAutoEvent(root(), ev, { now: clock() })
    } catch { /* 留痕失败不影响手动动作本身 */ }
  }

  return {
    status() {
      return readStatus({ root: root(), baseCfg, cfg: cfg(), live: getLive?.() || {}, events: getEvents?.() || [], startupInfo: getStartup?.() || null, now: clock() })
    },
    library(query = {}) {
      const q = { ...withMode(query), now: clock() }
      return readLibrary(root(), cfg(), q)
    },
    libraryOverview(query = {}) {
      const q = { ...withMode(query), now: clock() }
      return readLibraryOverview(root(), cfg(), q)
    },
    libraryCard(body = {}) {
      const q = withMode(body)
      return readLibraryCard(root(), cfg(), q?.id, { now: clock(), mode: q?.mode || null, view: q?.view || null })
    },
    libraryMap(query = {}) {
      const q = { ...withMode(query), now: clock() }
      return readLibraryMap(root(), cfg(), q)
    },
    inbox() { return readInbox(root()) },
    pending(query = {}) {
      const q = withMode(query)
      const mode = q.mode === 'companion' || q.mode === 'work' ? q.mode : null
      return { ...readPending(root(), clock(), mode ? { mode } : {}), ...(mode ? { mode } : {}) }
    },
    journal(query = {}) {
      const q = withMode(query)
      const mode = q.mode === 'companion' || q.mode === 'work' ? q.mode : null
      const limit = Math.max(1, Math.min(14, Number(query && query.limit ? query.limit : 7) || 7))
      const days = listJournalDays(root()).slice().reverse().slice(0, limit)
      let folded = null; let styleWarning = null
      if (mode) {
        try { folded = foldNoteStyleRows(readNoteStyleRows(root())) } catch (e) { folded = null; styleWarning = '小账本文风账读取失败，当前原文兜底：' + errorText(e) }
      }
      return {
        days: days.map((day) => {
          const markdown = readJournal(root(), day) || ''
          if (!folded) return { day, markdown }
          const styled = decorateJournalDay(root(), day, markdown, mode, folded)
          return { day, markdown, entries: styled.entries }
        }),
        ...(mode ? { mode } : {}),
        ...(styleWarning ? { styleWarning } : {}),
      }
    },
    settings() { return readSettings(root(), baseCfg) },
    preview(body) {
      const q = withMode(body)
      const mode = q?.mode && ['companion', 'work'].includes(String(q.mode)) ? String(q.mode) : null
      if (!mode) throw new Error('回忆测试必须带上模式或会话，不能做无模式的全部卡预演。')
      return dryRunRecall(root(), cfg(), { text: body?.query, now: clock(), mode })
    },

    // MODE-3：会话模式状态与手动绑定（只读状态不写账；绑定只写旁挂 session-modes.jsonl）。
    modeState(query = {}) {
      const sessionId = textOf(query.sessionId, 240).trim()
      const existing = sessionId ? getSessionMode(root(), sessionId) : null
      const mode = existing ? existing.mode : DEFAULT_MODE
      const mctx = readModeContext(root(), mode)
      const cards = loadCards(root()).cards
      let companion = 0
      let work = 0
      let shared = 0
      let unclassified = 0
      for (const c of cards) {
        const bucket = mctx.enabled ? mctx.bucketOf(c.id) : 'unclassified'
        if (bucket === 'companion') companion += 1
        else if (bucket === 'work') work += 1
        else if (bucket === 'shared') shared += 1
        else unclassified += 1
      }
      const counts = { companion, work, shared, unclassified }
      return {
        sessionId,
        mode,
        label: modeLabel(mode),
        bound: !!existing,
        source: existing ? existing.source : 'default',
        modeFilterOff: !mctx.enabled,
        counts,
        views: {
          companion: counts.companion + counts.shared,
          work: counts.work + counts.shared,
          shared: counts.shared,
        },
      }
    },
    bindSessionMode(body = {}) {
      const sessionId = textOf(body.sessionId, 240).trim()
      if (!sessionId) throw new Error('缺少 sessionId')
      const mode = normalizeActiveMode(body.mode)
      const r = setSessionMode(root(), sessionId, mode, {
        source: textOf(body.source, 40) || 'ui-selector',
        parentSessionId: textOf(body.parentSessionId, 240).trim() || null,
        note: textOf(body.note, 240),
        at: clock(),
      })
      return {
        ...r,
        ...this.modeState({ sessionId }),
        message: r.changed ? `已绑定${modeLabel(mode)}` : `当前已是${modeLabel(mode)}`,
      }
    },
    sharedCard(body = {}) {
      const card = loadCards(root()).cards.find((c) => c.id === textOf(body.id, 240).trim())
      if (!card) throw new Error(`没有找到这张卡：${textOf(body.id, 240)}`)
      return readLibraryCard(root(), cfg(), card.id, { now: clock(), view: 'shared' })
    },
    stageStyle(body = {}) {
      const cardId = textOf(body.cardId, 240).trim()
      const card = loadCards(root()).cards.find((c) => c.id === cardId)
      if (!card) throw new Error(`没有找到这张卡：${cardId}`)
      const bucket = readModeContext(root(), 'work').bucketOf(cardId)
      const mode = normalizeActiveMode(body.mode)
      if (!styleTargetAllowed(bucket, mode)) {
        throw new Error(bucket === 'shared' ? '共享卡不能登记这个模式的口吻。' : bucket === 'companion' ? '陪伴卡只登记陪伴口吻；工作模式下不显示它的改写稿。' : bucket === 'work' ? '工作卡只登记工作口吻；陪伴模式下不显示工作卡。' : '这张卡还没有归属，暂时不能登记文风稿。')
      }
      const view = bucket === 'shared' ? 'shared' : bucket
      const r = stageStyleVersion(root(), card, {
        mode,
        title: textOf(body.title, 300),
        body: textOf(body.body, 4000),
        editor: textOf(body.editor, 80) || '助手',
        reason: textOf(body.reason, 500),
        now: clock(),
        source: bucket === 'shared' ? 'ui-shared-editor' : 'ui-card-editor',
      })
      return { ...r, card: readLibraryCard(root(), cfg(), cardId, { now: clock(), view }).card, message: `已登记 ${modeLabel(mode)} 的待核对稿（v${r.row.styleVersion}），尚未生效。` }
    },
    setStyle(body = {}) {
      const cardId = textOf(body.cardId, 240).trim()
      const mode = normalizeActiveMode(body.mode)
      const status = String(body.status || '').trim()
      if (!['applied', 'revoked'].includes(status)) throw new Error('这里只能批准生效（applied）或撤回（revoked）')
      const card = loadCards(root()).cards.find((c) => c.id === cardId)
      if (!card) throw new Error(`没有找到这张卡：${cardId}`)
      const bucket = readModeContext(root(), 'work').bucketOf(cardId)
      if (!styleTargetAllowed(bucket, mode)) throw new Error(`这张卡的归属（${bucket || '未分类'}）不允许管理 ${mode} 口吻。`)
      const view = bucket === 'shared' ? 'shared' : bucket
      const expect = body.expectStyleVersion === undefined || body.expectStyleVersion === null ? null : Number(body.expectStyleVersion)
      const r = setStyleStatus(root(), {
        cardId, mode, status, card,
        expectStyleVersion: Number.isFinite(expect) ? expect : null,
        editor: textOf(body.editor, 80) || '助手',
        reason: textOf(body.reason, 500),
        now: clock(),
      })
      return {
        ...r,
        card: readLibraryCard(root(), cfg(), cardId, { now: clock(), view }).card,
        message: status === 'applied'
          ? `已批准 ${modeLabel(mode)} 文风 v${r.row.styleVersion} 生效；原文未改，可随时撤回。`
          : `已撤回 ${modeLabel(mode)} 文风；该模式恢复原文兜底。`,
      }
    },
    stageNoteStyle(body = {}) {
      const mode = normalizeActiveMode(body.mode)
      const targetId = textOf(body.targetId, 240).trim()
      const r = stageNoteStyle(root(), {
        targetId, mode, text: textOf(body.text, 8000),
        editor: textOf(body.editor, 80) || '助手', reason: textOf(body.reason, 500),
        now: clock(), source: 'api-note-style',
      })
      return { ...r, message: `已登记挂念/小账本的${modeLabel(mode)}待核对稿（v${r.row.styleVersion}），尚未生效；原文未改。` }
    },
    setNoteStyle(body = {}) {
      const mode = normalizeActiveMode(body.mode)
      const status = String(body.status || '').trim()
      if (!['applied', 'revoked'].includes(status)) throw new Error('这里只能批准生效（applied）或撤回（revoked）')
      const expect = body.expectStyleVersion === undefined || body.expectStyleVersion === null ? null : Number(body.expectStyleVersion)
      const r = setNoteStyleStatus(root(), {
        targetId: textOf(body.targetId, 240).trim(), mode, status,
        expectStyleVersion: Number.isFinite(expect) ? expect : null,
        editor: textOf(body.editor, 80) || '助手', reason: textOf(body.reason, 500), now: clock(),
      })
      return {
        ...r,
        message: status === 'applied'
          ? `已批准挂念/小账本的${modeLabel(mode)}文风 v${r.row.styleVersion} 生效；原文未改，可随时撤回。`
          : `已撤回挂念/小账本的${modeLabel(mode)}文风；该模式恢复原文兜底。`,
      }
    },
    noteStyles() { return noteStyleReport(root()) },

    promote(body = {}) {
      const input = {
        candidateId: textOf(body.candidateId, 200),
        weight: body.weight,
        kind: body.kind || 'anchor',
        title: textOf(body.title, 10000),
        body: textOf(body.body, 100000),
        tone: textOf(body.tone, 20),
        topic: textOf(body.topic, 120).trim(),
        scene: textOf(body.scene, 500).trim(),
        clues: listOf(body.clues),
      }
      if (body.exempt !== undefined && body.exempt !== '') input.exempt = textOf(body.exempt, 30)
      for (const k of ['section', 'tag', 'source', 'useWhen', 'notWhen', 'content']) {
        if (body[k] !== undefined) input[k] = textOf(body[k], k === 'content' ? 100000 : 1000)
      }
      const r = promoteCandidate(root(), input, { now: clock() })
      return { ...r, message: `已转正：写入${r.cards.map((c) => c.kind === 'anchor' ? '锚点卡' : '知识条目').join('、')}。` }
    },
    drop(body = {}) {
      const r = dismissCandidate(root(), { candidateId: textOf(body.candidateId, 200), reason: textOf(body.reason, 240) }, { now: clock() })
      return { ...r, message: '这张候选已标记为不留。候选历史没删，长期卡一张没动。' }
    },
    addPending(body = {}) {
      const now = clock()
      const requestId = textOf(body.requestId, 100).trim().replace(/[^A-Za-z0-9_-]/g, '')
      const sourceEventId = textOf(body.sourceEventId, 240).trim() || `ui:${requestId || randomUUID()}`
      if (requestId) {
        const prior = listAllPending(root()).find((p) => p.sourceEventId === sourceEventId)
        if (prior) return { id: prior.id, record: prior, duplicate: true, message: '这条挂念刚才已经记下了，没有重复写入。' }
      }
      const r = addPending(root(), {
        title: textOf(body.title, 1000), body: textOf(body.body, 10000),
        sourceEventId, clues: listOf(body.clues),
        remindAt: body.remindAt ? textOf(body.remindAt, 80) : undefined,
        expireAt: body.expireAt ? textOf(body.expireAt, 80) : undefined,
        intentState: body.intentState ? textOf(body.intentState, 30) : undefined,
        repeat: body.repeat ? textOf(body.repeat, 20) : undefined,
        evidence: body.evidence ? textOf(body.evidence, 2000) : undefined,
      }, { now })
      return { ...r, duplicate: false, message: '已记进挂念账。' }
    },
    closePending(body = {}) {
      const r = closePending(root(), {
        id: textOf(body.id, 200), result: textOf(body.result, 10000), resultEvidence: textOf(body.resultEvidence, 2000), remember: body.remember !== false,
      }, { now: clock() })
      const message = r.recovered
        ? '结果已回写；上次已写成的候选卡已找回并接上，没有重复生成。'
        : (r.candidateId ? '结果已回写；同时沉淀了一张候选卡，等之后复核。' : '结果已回写，没有沉淀候选。')
      return { ...r, message }
    },
    updatePending(body = {}) {
      const r = updatePending(root(), {
        id: textOf(body.id, 200),
        ...(body.intentState !== undefined ? { intentState: textOf(body.intentState, 30) } : {}),
        ...(body.remindAt !== undefined ? { remindAt: textOf(body.remindAt, 80) } : {}),
        ...(body.expireAt !== undefined ? { expireAt: textOf(body.expireAt, 80) } : {}),
        ...(body.repeat !== undefined ? { repeat: textOf(body.repeat, 20) } : {}),
        ...(body.evidence !== undefined ? { evidence: textOf(body.evidence, 2000) } : {}),
        ...(body.rearm === true ? { rearm: true } : {}),
      }, { now: clock() })
      return { ...r, message: '挂念计划已更新。' }
    },
    remindPending(body = {}) {
      const r = markPendingReminded(root(), { id: textOf(body.id, 200) }, { now: clock() })
      return { ...r, message: '已记提醒发出，挂念仍 open。' }
    },
    voidPending(body = {}) {
      const r = voidPending(root(), { id: textOf(body.id, 200), reason: textOf(body.reason, 2000) }, { now: clock() })
      return { ...r, message: '挂念已作废，没有沉淀候选。' }
    },
    setSetting(body = {}) {
      const key = textOf(body.key, 80)
      if (!key) throw new Error('缺少设置项 key')
      setConfigOverride(root(), baseCfg, key, body.value, { now: clock() })
      setCfg(effectiveConfig(baseCfg, root()))
      const note = ['recallHook', 'autoIndex', 'autoBackupOnStart'].includes(key)
        ? '这一项会在插件重载或下次启动后完全生效。'
        : (key === 'eveningHour' ? '接下来的一分钟定时检查起，按新的时间判断。' : '新值已立即生效。')
      return { ...readSettings(root(), baseCfg), message: note }
    },
    resetSetting(body = {}) {
      const key = textOf(body.key, 80)
      if (!key) throw new Error('缺少设置项 key')
      unsetConfigOverride(root(), baseCfg, key, { now: clock() })
      setCfg(effectiveConfig(baseCfg, root()))
      return { ...readSettings(root(), baseCfg), message: '这一项已恢复为插件初始值。' }
    },
    resetSettings() {
      resetConfigOverrides(root(), baseCfg)
      setCfg(effectiveConfig(baseCfg, root()))
      return { ...readSettings(root(), baseCfg), message: '已清空全部覆盖项，恢复为插件初始配置。各定时任务从下一次检查起按新设置运行。' }
    },
    backup(body = {}) {
      const label = textOf(body.label, 40).replace(/[\\/:*?"<>|]/g, '').trim()
      const r = backupStore(root(), { label, now: clock() })
      return { ...r, message: `备份完成：${r.files} 个文件，约 ${(r.bytes / 1024).toFixed(1)} KB。` }
    },
    backups() {
      return { dir: 'backups', backups: listBackups(root()) }
    },
    verifyBackup(body = {}) {
      const r = verifyBackup(root(), { name: textOf(body.name, 200) })
      const message = r.ok
        ? (r.legacy
          ? `校验通过（旧快照没有 sha256 指纹，只核对了文件存在与大小）：${r.files} 个文件。`
          : `校验通过：${r.files} 个文件，${r.checkedHashes} 个 sha256 指纹全部一致。`)
        : `校验未通过：${r.issues.slice(0, 3).join('；')}`
      return { ...r, message }
    },
    restoreBackup(body = {}) {
      const r = restoreBackup(root(), { name: textOf(body.name, 200), confirm: body.confirm, now: clock() })
      // 快照里的 config.json 可能和恢复前不同，立刻让本插件的 cfg 闭包对齐。
      setCfg(effectiveConfig(baseCfg, root()))
      emit({ type: 'restore-backup', message: `从 ${r.name} 恢复 ${r.restoredFiles} 个文件`, files: r.restoredFiles })
      return {
        ...r,
        message: `已从 ${r.name} 恢复 ${r.restoredFiles} 个文件；动刀前已自动留了一份安全备份（${r.safetyBackup}），当前库已复核一致。`,
      }
    },
    screenNow() {
      const r = screenNow(root(), { now: clock() })
      if (r.screened) {
        emit({ type: 'manual-screen', forDay: r.forDay, nominations: r.nominations, carriedOver: r.carriedOver, journalFound: r.journalFound === true })
      }
      return r
    },
    rebuildIndex() {
      const r = rebuildIndex(root(), { now: clock() })
      return { ...r, message: `索引已重建：${r.cardCount} 张卡 → ${r.clusterCount} 个主题簇、${r.cueCount} 条线索。` }
    },
    maintenanceInfo(query = {}) {
      const q = withMode(query)
      const cardId = textOf(q.cardId, 200).trim()
      const limit = Math.max(1, Math.min(500, Number(q.limit) || 200))
      const view = ['companion', 'work', 'shared'].includes(String(q.view || '')) ? String(q.view) : null
      const active = q.mode && ['companion', 'work'].includes(String(q.mode)) ? String(q.mode) : null
      if (active === 'companion' && view === 'work') throw new Error('陪伴模式不能查看工作记忆的维护账。')
      if (active === 'work' && view === 'companion') throw new Error('工作模式不能查看陪伴记忆的维护账。')
      // 维护中心跟随当前视图：陪伴/共享视图隐藏工作卡及其历史；工作视图显示工作+共享。
      const readMode = view === 'companion' ? 'companion' : (view === 'work' || view === 'shared') ? 'work' : active
      let allowed = null
      let bucketOf = null
      if (readMode) {
        const mctx = readModeContext(root(), readMode)
        bucketOf = (id) => mctx.bucketOf(id)
        if (view === 'companion') allowed = ['companion', 'shared']
        else if (view === 'work') allowed = ['work', 'shared']
        else if (view === 'shared') allowed = ['shared']
        else allowed = readMode === 'work' ? ['work', 'shared'] : ['companion', 'shared']
      }
      const allCards = listAllCards(root())
      const cards = allowed ? allCards.filter((c) => allowed.includes(bucketOf(c.id))) : allCards
      const visibleIds = new Set(cards.map((c) => c.id))
      const logsAll = listMaintenance(root(), { cardId: cardId || undefined, limit: allowed ? 2000 : limit })
      const logs = allowed ? logsAll.filter((l) => visibleIds.has(l.cardId)).slice(0, limit) : logsAll
      const canViewCard = cardId ? (!allowed || visibleIds.has(cardId)) : true
      const migrationsAll = listMigrations(root(), { limit: allowed ? 2000 : limit })
      return {
        schemaVersion: CARD_SCHEMA_VERSION,
        cards,
        logs,
        history: cardId && canViewCard ? listCardHistory(root(), cardId) : [],
        migrations: cardId ? [] : (allowed ? migrationsAll.filter((l) => !l.cardId || visibleIds.has(l.cardId)).slice(0, limit) : migrationsAll),
        counts: {
          active: cards.filter((c) => c.status === 'active').length,
          archived: cards.filter((c) => c.status === 'archived').length,
          retired: cards.filter((c) => c.status === 'retired').length,
        },
      }
    },
    editCard(body = {}) {
      const cardId = textOf(body.cardId, 240).trim()
      if (!cardId) throw new Error('缺少 cardId')
      const patch = {}
      for (const k of ['title', 'body', 'weight', 'tone', 'topic', 'scene', 'section', 'tag', 'source', 'useWhen', 'notWhen', 'content', 'clues']) {
        if (Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined) {
          patch[k] = k === 'clues' ? listOf(body[k]) : (k === 'body' || k === 'content' || k === 'useWhen' || k === 'notWhen' || k === 'title' || k === 'tone' || k === 'topic' || k === 'scene' || k === 'section' || k === 'tag' || k === 'source' ? textOf(body[k], k === 'body' ? 100000 : 30000) : body[k])
        }
      }
      const opts = { requestId: textOf(body.requestId, 200), now: clock(), cfg: cfg() }
      if (body.expectedRevision !== undefined && body.expectedRevision !== null) opts.expectedRevision = body.expectedRevision
      if (body.reason !== undefined) opts.reason = textOf(body.reason, 500)
      const r = editCard(root(), cardId, patch, opts)
      return {
        ...r,
        message: r.replay
          ? '这次保存刚才已经完成，没有重复修改。'
          : `已保存「${r.card?.meta?.title || cardId}」（rev ${r.record?.after?.revision ?? '新'}），改动前的原文已留档。`,
      }
    },
    archiveCard(body = {}) {
      const r = archiveCard(root(), textOf(body.cardId, 240).trim(), {
        requestId: textOf(body.requestId, 200), reason: textOf(body.reason, 500), now: clock(), cfg: cfg(),
      })
      return { ...r, message: r.replay ? '这次归档刚才已经完成，没有重复修改。' : '已归档：从图书馆、星图、召回中撤下，原文没删，随时可在维护记录里恢复。' }
    },
    retireCard(body = {}) {
      const r = retireCard(root(), textOf(body.cardId, 240).trim(), {
        requestId: textOf(body.requestId, 200), reason: textOf(body.reason, 500),
        supersededBy: textOf(body.supersededBy, 240).trim(), now: clock(), cfg: cfg(),
      })
      return { ...r, message: r.replay ? '这次退役刚才已经完成，没有重复修改。' : '已退役：从在役馆藏撤下，原文和退役前版本都保留。' }
    },
    restoreCard(body = {}) {
      const r = restoreCard(root(), textOf(body.cardId, 240).trim(), {
        requestId: textOf(body.requestId, 200), reason: textOf(body.reason, 500), now: clock(), cfg: cfg(),
      })
      return { ...r, message: r.replay ? '这次恢复刚才已经完成，没有重复修改。' : '已恢复在役：重新回到图书馆、星图与召回。' }
    },
    rollbackCard(body = {}) {
      const r = rollbackMaintenance(root(), {
        logId: textOf(body.logId, 240).trim(), requestId: textOf(body.requestId, 200),
        allowOverwrite: body.allowOverwrite === true, reason: textOf(body.reason, 500),
        now: clock(), cfg: cfg(),
      })
      return { ...r, message: r.replay ? '这次回退刚才已经完成，没有重复修改。' : '已回退到这条记录之前的版本，回退前的样子也留了档。' }
    },
    rollbackCardBatch(body = {}) {
      const r = rollbackBatch(root(), {
        batchId: textOf(body.batchId, 240).trim(), requestId: textOf(body.requestId, 200),
        allowPartial: body.allowPartial === true, reason: textOf(body.reason, 500),
        now: clock(), cfg: cfg(),
      })
      return {
        ...r,
        message: r.ok
          ? `已整批回退 ${r.rolledBack.length} 张卡。`
          : `有 ${r.conflicts.length} 张卡在这批之后又被改过；为免覆盖，整批没有动。`,
      }
    },
    migrateSchema(body = {}) {
      const r = migrateCardSchema(root(), {
        toVersion: body.toVersion === undefined ? CARD_SCHEMA_VERSION : body.toVersion,
        requestId: textOf(body.requestId, 200), dryRun: body.dryRun === true,
        now: clock(), cfg: cfg(),
      })
      return {
        ...r,
        message: r.dryRun
          ? `结构迁移预演：${r.planned.length} 张卡将从旧格式升级到 v${r.targetVersion}，只预演没有改文件。`
          : `结构迁移完成：${r.upgraded.length} 张卡升级到 v${r.targetVersion}，正文和语义字段未改。`,
      }
    },
  }
}

function sendJson(res, status, value) {
  if (res.writableEnded) return
  const text = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(text)
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) throw new Error('请求内容太大')
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('应为 JSON 对象')
    return value
  } catch (e) {
    throw new Error('请求内容不是有效的 JSON：' + e.message)
  }
}

// 同源、已由 DSH 鉴权的浏览器请求处理器；写操作额外要求自定义头，跨站表单/简单请求无法触发。
export async function handleMemoryApi(req, res, service) {
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    let path = url.pathname
    if (path === API_PREFIX) path = '/'
    else if (path.startsWith(API_PREFIX + '/')) path = path.slice(API_PREFIX.length)
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET') {
      const map = { '/status': 'status', '/inbox': 'inbox', '/pending': 'pending', '/settings': 'settings', '/backups': 'backups' }
      const query = Object.fromEntries(url.searchParams.entries())
      if (path === '/library') return sendJson(res, 200, { ok: true, data: service.library(Object.fromEntries(url.searchParams.entries())) })
      if (path === '/library/overview') return sendJson(res, 200, { ok: true, data: service.libraryOverview(query) })
      if (path === '/library/card') return sendJson(res, 200, { ok: true, data: service.libraryCard({ id: url.searchParams.get('id') || '', view: url.searchParams.get('view') || null, mode: url.searchParams.get('mode') || null, sessionId: url.searchParams.get('sessionId') || '' }) })
      if (path === '/library/map') return sendJson(res, 200, { ok: true, data: service.libraryMap(query) })
      if (path === '/library/maintenance') return sendJson(res, 200, { ok: true, data: service.maintenanceInfo(Object.fromEntries(url.searchParams.entries())) })
      if (path === '/mode/state') return sendJson(res, 200, { ok: true, data: service.modeState(query) })
      if (path === '/mode/shared/card') return sendJson(res, 200, { ok: true, data: service.sharedCard({ id: url.searchParams.get('id') || '' }) })
      if (path === '/pending') return sendJson(res, 200, { ok: true, data: service.pending(query) })
      if (path === '/note/styles') return sendJson(res, 200, { ok: true, data: service.noteStyles() })
      if (path === '/journal') return sendJson(res, 200, { ok: true, data: service.journal(query) })
      if (!map[path]) return sendJson(res, 404, { ok: false, error: '没有这个接口：' + path })
      return sendJson(res, 200, { ok: true, data: service[map[path]]() })
    }
    if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 GET 和 POST' })
    if (req.headers['x-yu-memory-ui'] !== '1') return sendJson(res, 403, { ok: false, error: '缺少本地页面请求标记' })
    const origin = req.headers.origin
    if (origin) {
      let originHost = null
      try { originHost = new URL(origin).host } catch { originHost = null }
      if (!originHost || originHost !== req.headers.host) return sendJson(res, 403, { ok: false, error: '不接受跨站请求' })
    }
    const body = await readJsonBody(req)
    const map = {
      '/preview': 'preview', '/inbox/promote': 'promote', '/inbox/drop': 'drop',
      '/pending/add': 'addPending', '/pending/close': 'closePending', '/pending/update': 'updatePending',
      '/pending/remind': 'remindPending', '/pending/void': 'voidPending',
      '/settings/set': 'setSetting', '/settings/reset-one': 'resetSetting', '/settings/reset-all': 'resetSettings',
      '/actions/backup': 'backup', '/actions/rebuild-index': 'rebuildIndex',
      '/actions/screen-now': 'screenNow', '/actions/verify-backup': 'verifyBackup',
      '/actions/restore-backup': 'restoreBackup',
      '/library/card/edit': 'editCard', '/library/card/archive': 'archiveCard',
      '/library/card/retire': 'retireCard', '/library/card/restore': 'restoreCard',
      '/library/card/rollback': 'rollbackCard', '/library/card/rollback-batch': 'rollbackCardBatch',
      '/library/migrate-schema': 'migrateSchema',
      '/mode/bind': 'bindSessionMode', '/mode/style/stage': 'stageStyle', '/mode/style/set': 'setStyle',
      '/note/style/stage': 'stageNoteStyle', '/note/style/set': 'setNoteStyle',
    }
    const fn = map[path]
    if (!fn) return sendJson(res, 404, { ok: false, error: '没有这个接口：' + path })
    return sendJson(res, 200, { ok: true, data: await service[fn](body) })
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: errorText(e) })
  }
}

export function installWebApi(ctx, service) {
  let web = null
  try {
    if (typeof ctx.get === 'function') web = ctx.get('webServer')
  } catch { web = null }
  if (!web) {
    try { web = ctx.webServer || null } catch { web = null }
  }
  if (!web || typeof web.register !== 'function') return { installed: false, reason: '当前 DSH 没有可用的 webServer 服务' }
  const handler = (req, res) => handleMemoryApi(req, res, service)
  let dispose = null
  try {
    dispose = web.register({ name: 'yu-memory-api', kind: 'prefix', path: API_PREFIX, handler })
  } catch (e) {
    return { installed: false, reason: '注册失败：' + errorText(e) }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ } })
  }
  return { installed: true, prefix: API_PREFIX }
}

// DSH 冷启动时，插件可能先于 webServer 服务就绪而 apply。这里先立即试一次（也让
// 普通单元测试/热重载沿用同步行为）；只有暂时拿不到服务时，才用 Cordis 的局部
// inject 等 webServer 出现再挂载。不能用对象级 inject，否则缺少服务的宿主连
// 记忆工具都不会加载。回调内拿到的是已就绪的子上下文，卸载时由它的 effect 释放路由。
export function installWebApiWhenReady(ctx, service, onInfo = () => {}) {
  let current = installWebApi(ctx, service)
  const publish = (info) => {
    current = info
    try { onInfo(info) } catch { /* 状态回调不能影响路由挂载 */ }
  }
  if (current.installed) {
    publish(current)
    return current
  }
  if (typeof ctx.inject !== 'function') return current
  publish({ installed: false, pending: true, reason: '正在等待 DSH webServer 服务就绪' })
  try {
    ctx.inject(['webServer'], (readyCtx) => {
      publish(installWebApi(readyCtx, service))
    })
  } catch (e) {
    publish({ installed: false, reason: '等待 webServer 服务失败：' + errorText(e) })
  }
  return current
}

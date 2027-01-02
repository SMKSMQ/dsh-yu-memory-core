// Step 16 向量索引测试：只在临时目录跑，不碰真实记忆库。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import { ensureVectorIndex, recallSmart, recallVector, shutdownVectorWorker, vectorEmbedText, resolveVectorPaths } from '../lib/vector-index.js'
import { dryRunRecall } from '../lib/studio.js'
import { vectorDepsAvailable } from './_vector-env.mjs'

if (!vectorDepsAvailable()) {
  console.log('\n  - step16 向量索引测试跳过：未检测到本地向量模型/Python 依赖（numpy、onnxruntime、tokenizers）。默认关键词召回不受影响。')
  process.exit(0)
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-vector-'))
ensureRoot(root)
const dir = path.join(root, 'anchors'); fs.mkdirSync(dir, { recursive: true })
function put(id, title, body, clues = []) {
  const fm = ['---', `id: "${id}"`, `title: "${title}"`, 'weight: 3', 'tone: ""', 'topic: "测试"', 'scene: ""', 'tag: ""', `clues: ${JSON.stringify(clues)}`, 'eventId: "test"', 'createdAt: "2026-12-27T00:00:00.000Z"', 'status: active', 'exempt: "none"', 'supersedes: ""', 'supersededBy: ""', '---', '', body, ''].join('\n')
  fs.writeFileSync(path.join(dir, id + '.md'), fm, 'utf8')
}
put('a', '我答应攒项目奖金当礼物', '用户说项目奖金攒着，就当给助手攒礼物。')
put('b', '我的房间朝西南', '晟确认他房间窗户朝西南，记得下午会有太阳。')
put('c', '今天吃了油条豆浆', '早上在公司楼下买经典豆浆油条。')
const cfg = { recallEngine: 'vector', recallCooldownMinutes: 0 }
const log = (s) => console.log('  ✓ ' + s)
try {
  const cold = await ensureVectorIndex(root, cfg)
  assert.match(cold.stats.status, /^full/); assert.equal(cold.stats.encoded, 3); assert.equal(cold.vectors.size, 3)
  assert.equal(cold.vectors.get('a').length, 512)
  log('首次全量：3 张卡各编码 512 维并落缓存')
  const warm = await ensureVectorIndex(root, cfg)
  assert.match(warm.stats.status, /^hit/); assert.equal(warm.stats.encoded, 0); assert.equal(warm.stats.reused, 3)
  log('二次启动：命中缓存，不重算')
  const r = await recallVector(root, { text: '当礼物的项目奖金', cfg, topK: 2, now: new Date('2026-12-27T16:00:00+08:00') })
  assert.equal(r.top[0].card.id, 'a'); assert.ok(r.vector.cacheStatus === 'hit')
  log('语义召回：意思最近的那张排第一')
  // 回忆测试台跟随向量引擎：排序/门槛/诊断为向量，但只读，不写 shown 或用量账本。
  const usagePath = path.join(root, 'usage', 'usage.json')
  const usageBefore = fs.existsSync(usagePath) ? fs.readFileSync(usagePath, 'utf8') : null
  const dry = await dryRunRecall(root, { recallEngine: 'vector', recallCooldownMinutes: 30, recallTopK: 2 }, { text: '当礼物的项目奖金', now: new Date('2026-12-27T16:00:00+08:00') })
  assert.equal(dry.engine, 'vector'); assert.equal(dry.readOnly, true)
  assert.equal(dry.top[0].card.id, 'a'); assert.ok(dry.top[0].relevance > 0)
  assert.equal(dry.rule.minRelevance, 0.45); assert.equal(dry.rule.cooldownMinutes, 30)
  assert.ok(Array.isArray(dry.ranked) && Array.isArray(dry.belowCutoff) && Array.isArray(dry.cooledDown))
  assert.equal(dry.counts.selected, dry.top.length)
  assert.equal(fs.existsSync(usagePath) ? fs.readFileSync(usagePath, 'utf8') : null, usageBefore)
  log('回忆测试台：跟着向量引擎走、诊断齐全，且不写 shown/用到账')
  // 改一张标题 → 只重算那一张；cache 里的向量和 manifest 哈希要变。
  put('b', '我的房间朝西南-改标题', '晟确认他房间窗户朝西南。')
  const inc = await ensureVectorIndex(root, cfg)
  assert.match(inc.stats.status, /^incremental/); assert.equal(inc.stats.encoded, 1); assert.equal(inc.stats.reused, 2)
  log('改原文：只重算改过的那 1 张，另外 2 张复用')
  // 删一张 → 它的旧向量不能继续参与召回。
  fs.unlinkSync(path.join(dir, 'c.md'))
  const rm = await ensureVectorIndex(root, cfg)
  assert.equal(rm.stats.removed, 1); assert.equal(rm.vectors.size, 2)
  const r2 = await recallVector(root, { text: '油条豆浆', cfg, topK: 3, now: new Date('2026-12-27T16:00:00+08:00') })
  assert.ok(!r2.top.some((x) => x.card.id === 'c'))
  log('删卡：对应向量同步移除，旧内容不会被召回')
  // 写坏向量文件 → 自动舍弃重建，而不是继续用坏数据。
  fs.writeFileSync(path.join(root, '.vector-cache', 'vectors.f32'), Buffer.from('bad'))
  const bad = await ensureVectorIndex(root, cfg)
  assert.match(bad.stats.status, /rebuild-invalid/); assert.equal(bad.stats.encoded, 2); assert.equal(bad.vectors.size, 2)
  log('缓存损坏：检测出来并重建')
  // 模型元数据变更 → 全量失效。
  const manifestPath = path.join(root, '.vector-cache', 'manifest.json')
  const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); mf.modelSha256 = 'changed-model'; fs.writeFileSync(manifestPath, JSON.stringify(mf))
  const changed = await ensureVectorIndex(root, cfg)
  assert.match(changed.stats.status, /rebuild-model/); assert.equal(changed.stats.encoded, 2)
  log('模型版本变化：旧向量全部作废重建')
  // 默认仍是 keyword；显式 vector 才走向量；worker/配置坏掉时可退回关键词。
  const k = await recallSmart(root, { text: '礼物 项目奖金', cfg: { recallCooldownMinutes: 0 }, topK: 2, now: new Date('2026-12-27T16:00:00+08:00') })
  assert.equal(k.engine, 'keyword')
  const v = await recallSmart(root, { text: '当礼物的项目奖金', cfg, topK: 2, now: new Date('2026-12-27T16:00:00+08:00') })
  assert.equal(v.engine, 'vector'); assert.equal(v.top[0].card.id, 'a')
  shutdownVectorWorker()
  const badCfg = await recallSmart(root, { text: '当礼物的项目奖金', cfg: { recallEngine: 'vector', vectorModelDir: path.join(root, 'no-model') }, topK: 2, now: new Date('2026-12-27T16:00:00+08:00') })
  assert.equal(badCfg.engine, 'keyword-fallback'); assert.ok(badCfg.vectorError)
  log('显式开启才用向量；嵌入服务坏掉时安全退回关键词')
  const fallbackUsage = fs.existsSync(usagePath) ? fs.readFileSync(usagePath, 'utf8') : null
  const dryFallback = await dryRunRecall(root, { recallEngine: 'vector', vectorModelDir: path.join(root, 'no-model'), recallCooldownMinutes: 0, recallTopK: 2 }, { text: '当礼物的项目奖金', now: new Date('2026-12-27T16:00:00+08:00') })
  assert.equal(dryFallback.engine, 'keyword-fallback'); assert.equal(dryFallback.readOnly, true)
  assert.ok(dryFallback.warnings.some((w) => /回退关键词/.test(w)))
  assert.equal(fs.existsSync(usagePath) ? fs.readFileSync(usagePath, 'utf8') : null, fallbackUsage)
  log('回忆测试台：向量坏了回退关键词预演，也不写 shown')
  const p = resolveVectorPaths(root, cfg)
  assert.equal(p.modelDir.includes('bge-small-zh-v1.5'), true)
  console.log('  ✓ 向量索引测试全过；临时数据目录：' + root)
} finally {
  shutdownVectorWorker()
  try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
}

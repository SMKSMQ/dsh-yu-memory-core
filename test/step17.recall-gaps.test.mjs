// Step 17 三缺口回归：多轮指代上下文、标题更正/时效重排、当前状态问句开关。
// 全部在临时目录跑真实向量，不碰真实记忆库。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureRoot } from '../lib/boundary.js'
import { recallVector, recallSmart, shutdownVectorWorker } from '../lib/vector-index.js'
import { buildAutoRecallContextSmart } from '../lib/routine.js'
import { buildRecallQuery, isCurrentStateQuery, correctionMarker, rerankVectorItems } from '../lib/rerank.js'
import { vectorDepsAvailable } from './_vector-env.mjs'

const log = (s) => console.log('  ✓ ' + s)
// 纯函数：查询改写 & 标记规则
const ctx = ['第一句旧话', '第二句旧话', '第三句旧话', '第四句最近']
assert.equal(buildRecallQuery('它跑的是哪个脚本？', ctx), '它跑的是哪个脚本？\n它跑的是哪个脚本？\n第二句旧话\n第三句旧话\n第四句最近')
assert.equal(buildRecallQuery('用户老家在哪？', []), '用户老家在哪？')
assert.equal(isCurrentStateQuery('用户现在还打算继续做游戏开发吗？'), true)
assert.equal(isCurrentStateQuery('用户老家是本省哪座城市？'), false)
assert.equal(correctionMarker({ title: '小岚更正：工作日晚上九点后不回工作消息' }), 1)
assert.equal(correctionMarker({ title: '挂件形象换成知性版' }), 0.6)
assert.equal(correctionMarker({ title: '挂件新形象定稿' }), 0.4)
assert.equal(correctionMarker({ title: '挂件里穿卫衣的是我', body: '这不是更正卡，正文提到更正不算' }), 0)
log('改写/当前状态/更正标记的纯规则稳定')

// 纯函数：新卡（更正、更晚、字面更贴）应压过语义略高的旧泛化卡；非当前问句不启用更正时效加权
const cards = [
  { id: 'old', title: '游戏开发的一点旧想法', clues: ['游戏'], body: '', createdAt: '2026-11-29T00:00:00Z' },
  { id: 'new', title: '以后不做游戏开发了-专心记忆插件', clues: ['游戏开发', '暂停'], body: '', createdAt: '2026-12-13T00:00:00Z' },
]
const rawItems = [
  { card: cards[0], relevance: 0.74, exempt: false },
  { card: cards[1], relevance: 0.70, exempt: false },
]
const now = new Date('2026-12-31T09:45:00+08:00')
const rrCurrent = rerankVectorItems(rawItems, { cards, query: '用户现在还打算继续做游戏开发吗？', now })
assert.equal(rrCurrent.items[0].card.id, 'new')
assert.ok(rrCurrent.items[0].rankScore > rrCurrent.items[1].rankScore)
assert.equal(rrCurrent.meta.currentIntent, true)
assert.ok(rrCurrent.items[0].rerank.correction > 0)
const rrPast = rerankVectorItems(rawItems, { cards, query: '游戏开发的历史资料有哪些？', now })
assert.equal(rrPast.items[0].card.id, 'old')
assert.equal(rrPast.meta.currentIntent, false)
log('重排：当前状态问句让更正新卡胜出；普通问句不乱动排序')

// 纯函数：临时改期/改地方的新卡，字面覆盖只擦到相对阈值边，也应被当前状态问句抬上来；
// 问“原来/以前”这类过去句时不启用当前时效加权，旧卡仍是第一。
assert.equal(isCurrentStateQuery('小岚这段时间下午一般去哪家咖啡馆？'), true)
assert.equal(isCurrentStateQuery('小岚体检原来约在哪天上午？'), false)
assert.equal(correctionMarker({ title: '小岚常去的转角咖啡装修，这段时间改去书店咖啡角' }), 0.6)
const checkupCards = [
  { id: 'checkup-old', title: '小岚体检预约11月3日上午在社区医院（旧安排）', clues: ['小岚', '体检', '11月3日', '社区医院', '旧安排'], body: '', createdAt: '2026-10-20T10:00:00+08:00' },
  { id: 'checkup-new', title: '小岚体检改到11月6日上午在市一院（更正）', clues: ['小岚', '体检', '改到', '11月6日', '市一院'], body: '', createdAt: '2026-10-28T10:00:00+08:00' },
]
const checkupRaw = [
  { card: checkupCards[0], relevance: 0.75, exempt: false },
  { card: checkupCards[1], relevance: 0.663, exempt: false },
]
const rrCheckupNow = rerankVectorItems(checkupRaw, { cards: checkupCards, query: '小岚的体检现在约在哪天上午？', now })
assert.equal(rrCheckupNow.items[0].card.id, 'checkup-new')
assert.ok(rrCheckupNow.items[0].rerank.recency > 0, '字面覆盖擦边的更正新卡仍应拿到时效分')
const rrCheckupPast = rerankVectorItems(checkupRaw, { cards: checkupCards, query: '小岚体检原来约在哪天上午？', now })
assert.equal(rrCheckupPast.items[0].card.id, 'checkup-old')
const cafeCards = [
  { id: 'cafe-old', title: '小岚平时下午去转角咖啡写东西', clues: ['小岚', '下午', '咖啡馆', '转角咖啡'], body: '', createdAt: '2026-10-01T10:00:00+08:00' },
  { id: 'cafe-new', title: '小岚常去的转角咖啡装修，这段时间改去书店咖啡角', clues: ['小岚', '咖啡馆', '转角咖啡', '装修', '书店咖啡角'], body: '', createdAt: '2026-12-01T10:00:00+08:00' },
]
const rrCafe = rerankVectorItems([
  { card: cafeCards[0], relevance: 0.71, exempt: false },
  { card: cafeCards[1], relevance: 0.645, exempt: false },
], { cards: cafeCards, query: '小岚这段时间下午一般去哪家咖啡馆？', now })
assert.equal(rrCafe.items[0].card.id, 'cafe-new')
log('重排：临时改期/改去的更正新卡也胜出；“原来”过去句仍让旧卡第一')

if (vectorDepsAvailable()) {
// 临时馆藏：真实向量 + 上下文替身
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yu-recall-gaps-'))
ensureRoot(root)
const dir = path.join(root, 'anchors'); fs.mkdirSync(dir, { recursive: true })
function put(id, { title, body, clues = [], createdAt = '2026-12-31T00:00:00Z' }) {
  const fm = ['---', `id: "${id}"`, `title: ${JSON.stringify(title)}`, 'weight: 3', 'tone: ""', 'topic: "测试"', 'scene: ""', 'tag: ""', `clues: ${JSON.stringify(clues)}`, 'eventId: "test"', `createdAt: "${createdAt}"`, 'status: active', 'exempt: "none"', 'supersedes: ""', 'supersededBy: ""', '---', '', body, ''].join('\n')
  fs.writeFileSync(path.join(dir, id + '.md'), fm, 'utf8')
}
put('tail-now', { title: '用户照纸样剪了硬纸板尾翼-跑的是 demo_show.py 慢摇脚本', clues: ['尾翼', '硬纸板', '舵机', '脚本'], body: '用户用快递硬纸板剪了尾翼，装在 SG90 白色摇臂上。视频里它真的跟着摇起来了，跑的是 demo_show.py 脚本；尾巴是两瓣圆尾鳍，翼展约 144mm。' })
put('sunset', { title: '老家江城的晚霞照片-下面那片林子是植物园', clues: ['晚霞', '江城', '植物园'], body: '2025 年 7 月拍的晚霞，天上金色碎云镶边，下面那片绿林就是老家旁边的植物园。', createdAt: '2025-07-30T18:59:23+08:00' })
put('tea', { title: '用户喜欢喝无糖乌龙茶', clues: ['乌龙茶', '饮料'], body: '用户口渴的时候喜欢买无糖乌龙茶。', createdAt: '2026-11-20T00:00:00Z' })
const cfg = { recallEngine: 'vector', recallCooldownMinutes: 0, recallTopK: 3 }
const pastTurns = ['用户用快递盒剪的尾翼已经装在舵机上了。', '他拍的视频里它真的跟着摇起来了。']
try {
  const r = await recallVector(root, { text: '它跑的是哪个脚本？', context: pastTurns, topK: 3, cfg, now, quotas: false })
  assert.equal(r.vector.contextUsed, true)
  assert.ok(r.top[0], '应至少有一张卡过阈值')
  assert.equal(r.top[0].card.id, 'tail-now')
  assert.ok(r.top[0].rerank, '返回条目带重排明细')
  const rNoCtx = await recallVector(root, { text: '它跑的是哪个脚本？', topK: 3, cfg, now, quotas: false })
  assert.equal(rNoCtx.vector.contextUsed, false)
  log('指代问句「它跑的是哪个脚本？」配上下文后：尾翼脚本卡排第一，且不走硬编码')

  // 自动召回上下文接口也吃 context
  const auto = await buildAutoRecallContextSmart(root, cfg, '它跑的是哪个脚本？', { now, context: pastTurns })
  assert.ok(auto && auto.includes('demo_show.py'))
  log('自动召回入口同样把上下文喂给了向量查询')

  // 当前状态更新：旧卡不压新卡（集成）
  put('game-old', { title: '他不靠游戏吃饭，慢慢做', clues: ['游戏', '慢慢做'], body: '用户说做游戏不靠它吃饭，慢慢做。', createdAt: '2026-11-29T15:00:00Z' })
  put('game-stop', { title: '以后不做游戏开发了-专心记忆插件', clues: ['游戏开发', '暂停', '专心记忆插件'], body: '用户说以后暂时也不做游戏开发了，专心把记忆插件弄好。', createdAt: '2026-12-13T22:17:06+08:00' })
  const g = await recallVector(root, { text: '用户现在还打算继续做游戏开发吗？', topK: 3, cfg, now, quotas: false })
  assert.equal(g.top[0].card.id, 'game-stop')
  assert.equal(g.vector.rerank.applied, true)
  log('当前状态更新：新方向卡排第一，旧游戏卡不压它')

  // recallSmart 透传 context
  const smart = await recallSmart(root, { text: '它跑的是哪个脚本？', context: pastTurns, topK: 3, cfg, now })
  assert.equal(smart.engine, 'vector')
  assert.equal(smart.top[0].card.id, 'tail-now')
  log('recallSmart 透传上下文成功')
  console.log('  ✓ 三缺口回归测试全过；临时目录：' + root)
} finally {
  shutdownVectorWorker()
  try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
}
} else {
  console.log('\n  - step17 的向量 + 上下文用例跳过：未检测到本地向量依赖；关键词路径的缺口回归已在上面跑完。')
}

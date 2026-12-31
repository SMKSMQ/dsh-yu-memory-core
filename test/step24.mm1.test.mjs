// Step 24 MM-1 画面卡手工小试点：只存派生摘要 + 原图指针；按场景/氛围/人物检索；
// 相似不同照片不互串；没有就报没有；原图丢失/变更自动失效；删派生卡不删原图。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureRoot } from '../lib/boundary.js'
import { PATHS } from '../lib/contract.js'
import { addVisualCard, searchVisualCards, listVisualCards, removeVisualCard } from '../lib/visual-card.js'

const log = (s) => console.log('  ✓ ' + s)
const roots = []
let passed = 0
function ok(name, fn) { fn(); passed += 1; log(name) }
function freshRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-mm1-${tag}-`))
  roots.push(root)
  ensureRoot(root)
  return root
}
function fakePhoto(root, name, bytes = 'fake-jpeg-bytes') {
  const p = path.join(root, name)
  fs.writeFileSync(p, bytes)
  return p
}

try {
  ok('24.1 登记真实原图派生卡：只写摘要/标签与原图指针，不复制图片；按场景能找到', () => {
    const root = freshRoot('add')
    const photo = fakePhoto(root, 'sunset.jpg', 'sunset-original-bytes')
    const card = addVisualCard(root, {
      id: 'vc-sunset', title: '老家江城的晚霞', originalPath: photo, photographer: '用户',
      capturedAt: '2025-07-30T18:59:23+08:00',
      scene: '傍晚的天空布满羽毛状碎云，蓝天上带金边粉橙；下方是大片植物园绿林和街口广场。',
      moodTags: '宁静,舒展,晚霞', subjects: '用户老家,江城,植物园', keywords: '老家,江城,晚霞,天空,云,植物园,晚霞照片',
      relatedCardIds: 'card-20261231-090721-bc94', relatedConversation: '用户分享的老家晚霞照片',
    }, { now: new Date('2026-12-31T13:20:00+08:00') })
    const file = path.join(root, PATHS.visualCardsDir, 'vc-sunset.json')
    assert.equal(fs.existsSync(file), true)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.derived, true)
    assert.equal(saved.cardType, 'visual')
    assert.equal(saved.originalPath, path.resolve(photo))
    assert.equal(saved.originalSha256, crypto.createHash('sha256').update('sunset-original-bytes').digest('hex'))
    assert.equal(saved.relatedCardIds[0], 'card-20261231-090721-bc94')
    assert.equal(fs.readdirSync(path.join(root, PATHS.visualCardsDir)).filter((n) => /\.(jpg|png)$/i.test(n)).length, 0, '不复制原图')
    const r = searchVisualCards(root, '老家那天的晚霞')
    assert.equal(r.hits.length, 1)
    assert.equal(r.hits[0].card.id, 'vc-sunset')
    assert.match(r.hits[0].card.scene, /植物园/)
    assert.deepEqual(searchVisualCards(root, '那天早饭吃的什么').hits, [])
  })

  ok('24.2 相似但不同的照片不互串：夜景只回夜景、晚霞只回晚霞', () => {
    const root = freshRoot('two')
    const a = fakePhoto(root, 'sunset.jpg', 'sunset-A')
    const b = fakePhoto(root, 'night.jpg', 'night-B')
    addVisualCard(root, { id: 'vc-sunset', title: '老家江城的晚霞', originalPath: a, scene: '傍晚金边粉橙碎云，下方植物园绿林。', moodTags: '宁静,晚霞', keywords: '老家,晚霞,天空,云,植物园' })
    addVisualCard(root, { id: 'vc-night', title: '大城自家窗外的夜景', originalPath: b, scene: '两栋高楼夹着灰紫夜空，中景挂着 Hotel 绿色招牌的酒店，楼下树影路灯。', moodTags: '安静,夜景', subjects: '大城,窗外,酒店,高楼', keywords: '窗外,夜景,大城,酒店,灯,灰紫' })
    const night = searchVisualCards(root, '大城窗外夜景')
    assert.equal(night.hits[0].card.id, 'vc-night')
    assert.equal(night.hits.some((h) => h.card.id === 'vc-sunset'), false)
    const sunset = searchVisualCards(root, '晚霞')
    assert.equal(sunset.hits[0].card.id, 'vc-sunset')
    assert.equal(sunset.hits.some((h) => h.card.id === 'vc-night'), false)
  })

  ok('24.3 校验：重复 id、缺原图、不支持格式都拒绝', () => {
    const root = freshRoot('check')
    const photo = fakePhoto(root, 'tail.jpg')
    addVisualCard(root, { id: 'vc-tail', title: '纸板小尾巴', originalPath: photo, scene: '两片硬纸板用热熔胶连成两节尾翼。', keywords: '纸板,尾巴,舵机' })
    assert.throws(() => addVisualCard(root, { id: 'vc-tail', title: '重复', originalPath: photo, scene: '重复' }), /已存在/)
    assert.throws(() => addVisualCard(root, { id: 'vc-missing', title: '无', originalPath: path.join(root, 'nope.jpg'), scene: '无' }), /原图找不到/)
    const txt = fakePhoto(root, 'note.txt')
    assert.throws(() => addVisualCard(root, { id: 'vc-txt', title: '错', originalPath: txt, scene: '错' }), /只支持/)
  })

  ok('24.4 删除只删派生卡、不删原图；原图变了/丢了自动失效并清理派生卡', () => {
    const root = freshRoot('del')
    const photo = fakePhoto(root, 'tail.jpg', 'v1')
    addVisualCard(root, { id: 'vc-tail', title: '纸板小尾巴', originalPath: photo, scene: '两节纸板尾翼。', keywords: '纸板,尾巴' })
    const removed = removeVisualCard(root, 'vc-tail')
    assert.equal(removed.removed, 'vc-tail')
    assert.equal(fs.existsSync(photo), true, '原图必须还在')
    assert.deepEqual(searchVisualCards(root, '纸板尾巴').hits, [])
    assert.equal(listVisualCards(root).cards.length, 0)

    const p2 = fakePhoto(root, 'night.jpg', 'v1')
    addVisualCard(root, { id: 'vc-night', title: '窗外夜景', originalPath: p2, scene: '灰紫夜空和酒店招牌。', keywords: '窗外,夜景' })
    fs.writeFileSync(p2, 'changed')
    const l = listVisualCards(root)
    assert.equal(l.cards.length, 0)
    assert.equal(l.pruned, 1)
    assert.equal(fs.existsSync(path.join(root, PATHS.visualCardsDir, 'vc-night.json')), false)
    assert.equal(fs.existsSync(p2), true, '原图变更也不删原图')
  })

  console.log(`step24 ok: ${passed} 组`)
} finally {
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch {} }
}

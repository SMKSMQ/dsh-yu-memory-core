// Step 28 阶段4：改写稿机器事实核对（数字、日期、路径、引号原话、关键专名）。
import assert from 'node:assert/strict'
import { extractFactTokens, checkStyleFacts, describeFactIssues } from '../lib/mode-factcheck.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}

ok('28.1 只改口吻、不改数字/日期/路径/引号原话时通过', () => {
  const source = '2026-12-30 晚，林晓在 D:\\示例工作区 里说「先备份再改」，给尾巴留了 3 处固定点。'
  const draft = '2026-12-30 晚，林晓在 D:\\示例工作区 里说「先备份再改」，还给尾巴留了 3 处固定点。'
  const r = checkStyleFacts(source, draft)
  assert.equal(r.ok, true, describeFactIssues(r))
})

ok('28.2 漏掉原文里的时长单位/日期/引号原话会被拦下', () => {
  const source = '2026-12-30 晚，舵机演示留 5 秒起手时间，并写着「先停中位保持」。'
  const draft = '2026-12-30 晚，舵机演示留 5 分钟起手时间，并写着「先停住」。'
  const r = checkStyleFacts(source, draft)
  assert.equal(r.ok, false)
  assert.ok(r.missing.some((x) => x.includes('5秒')), JSON.stringify(r.missing))
  assert.ok(r.missing.some((x) => x.includes('先停中位保持')), JSON.stringify(r.missing))
})

ok('28.3 编造原文没有的数字/英文标识会被标记为多余事实', () => {
  const source = '今天去海边散步，晚风很轻。'
  const draft = '今天 2 次去海边散步，晚风很轻，顺便跑了 npm test。'
  const r = checkStyleFacts(source, draft)
  assert.equal(r.ok, false)
  assert.ok(r.extra.length >= 2, JSON.stringify(r.extra))
})

ok('28.4 丢掉原文专名会被单独点名', () => {
  const source = '林晓和小满在示例小镇一起看手工船模。'
  const draft = '他在老家一起看手工船模。'
  const r = checkStyleFacts(source, draft)
  assert.deepEqual(r.missingNames.sort(), ['小满', '示例小镇', '林晓'].sort())
})

ok('28.5 抽取器识别中文数量、URL 与版本号', () => {
  const f = extractFactTokens('三条中心线、w5 权重、https://example.com/a?b=1 和 v0.35.0')
  assert.ok(f.tokens.includes('三条'))
  assert.ok(f.tokens.includes('w5'))
  assert.ok(f.tokens.includes('https://example.com/a?b=1'))
  assert.ok(f.tokens.includes('v0.35.0'))
})

console.log(`  ✓ Step 28 事实核对测试全过（${passed} 组）`)

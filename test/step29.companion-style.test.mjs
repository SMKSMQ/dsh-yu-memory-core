// Step 29：陪伴口吻本地配置（规则 + 样例），确认只影响陪伴模式、可关闭、坏配置不拦主流程。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureRoot } from '../lib/boundary.js'
import {
  COMPANION_STYLE_PATH,
  readCompanionStyle,
  buildCompanionStylePrompt,
} from '../lib/mode-companion-style.js'
import { buildModePrompt } from '../lib/mode-state.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name) } catch (e) { console.error('  ✗ ' + name + '\n' + (e.stack || e.message)); throw e }
}
function tempRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yu-style29-${tag}-`))
  ensureRoot(root)
  return root
}
function writeStyle(root, value) {
  const abs = path.join(root, ...COMPANION_STYLE_PATH.split('/'))
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8')
}
const config = {
  version: 1,
  enabled: true,
  rules: ['先接话，再顺着说。', '别主动列点。'],
  examples: [
    { id: 'e1', scene: '轻松接话', user: '我有个事想问你', reply: '你问，我听着呢。' },
    { id: 'e2', scene: '短回应', user: '遵命（笑）', reply: '乖。' },
  ],
}

await ok('29.1 缺配置或 enabled:false 时完全不注入', () => {
  const a = tempRoot('missing')
  assert.equal(readCompanionStyle(a).exists, false)
  assert.equal(buildCompanionStylePrompt('companion', a), '')
  const b = tempRoot('off')
  writeStyle(b, { ...config, enabled: false })
  const r = readCompanionStyle(b)
  assert.equal(r.exists, true)
  assert.equal(r.enabled, false)
  assert.equal(buildCompanionStylePrompt('companion', b), '')
})

await ok('29.2 enabled:true 时只给陪伴模式，工作模式始终为空', () => {
  const root = tempRoot('on')
  writeStyle(root, config)
  const r = readCompanionStyle(root)
  assert.equal(r.enabled, true)
  assert.equal(r.examples.length, 2)
  const p = buildCompanionStylePrompt('companion', root)
  for (const s of ['陪伴口吻风格', '先接话，再顺着说', '你问，我听着呢', '〔短回应〕', '他：遵命（笑）', '你：乖。']) assert.ok(p.includes(s), s)
  assert.equal(buildCompanionStylePrompt('work', root), '')
  assert.equal(buildCompanionStylePrompt('invalid', root), '')
  assert.ok(buildModePrompt('companion').includes('陪伴曦'))
  assert.ok(buildModePrompt('work').includes('秘书曦'))
})

await ok('29.3 规则与样例可以分开取用，样例只当口吻不当事实', () => {
  const root = tempRoot('parts')
  writeStyle(root, config)
  const onlyRules = buildCompanionStylePrompt('companion', root, { includeExamples: false })
  assert.ok(onlyRules.includes('先接话，再顺着说'))
  assert.ok(!onlyRules.includes('你问，我听着呢'))
  const onlyExamples = buildCompanionStylePrompt('companion', root, { includeRules: false })
  assert.ok(!onlyExamples.includes('先接话，再顺着说'))
  assert.ok(onlyExamples.includes('你问，我听着呢'))
  assert.ok(onlyExamples.includes('不要照抄句子'))
})

await ok('29.4 坏 JSON / 错误版本静默回退；非法样例和超量样例被截断', () => {
  const bad = tempRoot('bad')
  writeStyle(bad, '{not json')
  assert.ok(readCompanionStyle(bad).error)
  assert.equal(buildCompanionStylePrompt('companion', bad), '')
  const wrong = tempRoot('wrong')
  writeStyle(wrong, { ...config, version: 2 })
  assert.ok(readCompanionStyle(wrong).error)
  assert.equal(buildCompanionStylePrompt('companion', wrong), '')
  const messy = tempRoot('messy')
  writeStyle(messy, { version: 1, enabled: true, rules: ['', 123, '规则一'], maxExamples: 99, examples: [
    null, { user: '', reply: 'x' }, { user: 'u1', reply: 'r1' }, { user: 'u2', reply: 'r2' }, { user: 'u3', reply: 'r3' },
    { user: 'u4', reply: 'r4' }, { user: 'u5', reply: 'r5' }, { user: 'u6', reply: 'r6' }, { user: 'u7', reply: 'r7' },
  ] })
  const r = readCompanionStyle(messy)
  assert.equal(r.rules.length, 1)
  assert.equal(r.examples.length, 6)
  assert.equal(r.error, '')
})

await ok('29.5 系统提示注入点只对 companion 附加风格块，不动任何记忆卡', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const routine = fs.readFileSync(path.join(here, '..', 'lib', 'routine.js'), 'utf8')
  assert.ok(routine.includes("import { buildCompanionStylePrompt } from './mode-companion-style.js'"))
  assert.ok(routine.includes('const style = buildCompanionStylePrompt(bound.mode, cfg.root)'))
  assert.ok(routine.includes('if (style) parts.push(style)'))
  assert.ok(!/write/i.test(buildCompanionStylePrompt.toString()))
})

console.log(`step29 tests: ${passed} passed`)

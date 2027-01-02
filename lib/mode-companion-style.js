// MODE-4：陪伴口吻的本地风格配置（只读、只影响 companion 模式的提示词）。
// 配置不属于长期记忆卡；不存在的配置等同于未启用，损坏时静默回退到原规则。
import { readText } from './boundary.js'

export const COMPANION_STYLE_PATH = 'modes/companion-style.json'
export const COMPANION_STYLE_MAX_EXAMPLES = 6
export const COMPANION_STYLE_MAX_EXAMPLE_CHARS = 3600

function clip(v, max) {
  if (typeof v !== 'string') return ''
  return v.replace(/\r\n/g, '\n').trim().slice(0, max)
}

// 读取并校验本地风格配置。返回 errors 而不是抛异常，调用方据此决定回退。
export function readCompanionStyle(root) {
  let text
  try { text = readText(root, COMPANION_STYLE_PATH) } catch (e) {
    return { exists: true, enabled: false, rules: [], examples: [], error: e.message || '读取失败' }
  }
  if (text === null) return { exists: false, enabled: false, rules: [], examples: [], error: '' }
  let cfg
  try { cfg = JSON.parse(text) } catch {
    return { exists: true, enabled: false, rules: [], examples: [], error: 'companion-style.json 不是合法 JSON' }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || cfg.version !== 1) {
    return { exists: true, enabled: false, rules: [], examples: [], error: 'companion-style.json 需要 version:1 的对象' }
  }
  const enabled = cfg.enabled === true
  const rules = []
  if (Array.isArray(cfg.rules)) {
    for (const r of cfg.rules) {
      const s = clip(r, 260)
      if (s) rules.push(s)
      if (rules.length >= 8) break
    }
  }
  const wanted = Number.isInteger(cfg.maxExamples) && cfg.maxExamples >= 0
    ? Math.min(cfg.maxExamples, COMPANION_STYLE_MAX_EXAMPLES)
    : COMPANION_STYLE_MAX_EXAMPLES
  const examples = []
  let chars = 0
  if (Array.isArray(cfg.examples)) {
    for (const e of cfg.examples) {
      if (!e || typeof e !== 'object' || examples.length >= wanted) continue
      const user = clip(e.user, 320)
      const reply = clip(e.reply, 520)
      if (!user || !reply) continue
      const size = user.length + reply.length
      if (chars + size > COMPANION_STYLE_MAX_EXAMPLE_CHARS) break
      chars += size
      examples.push({
        id: clip(e.id, 40) || `ex-${examples.length + 1}`,
        scene: clip(e.scene, 12) || '日常',
        user,
        reply,
      })
    }
  }
  return { exists: true, enabled, rules, examples, error: '' }
}

// 只有陪伴模式会拿到风格块；工作模式即使配置 enabled 也返回空字符串。
export function buildCompanionStylePrompt(mode, root, { includeRules = true, includeExamples = true } = {}) {
  if (mode !== 'companion') return ''
  const cfg = readCompanionStyle(root)
  if (!cfg.enabled || cfg.error) return ''
  const rules = includeRules ? cfg.rules : []
  const examples = includeExamples ? cfg.examples : []
  if (!rules.length && !examples.length) return ''
  const lines = ['【记忆核心 · 陪伴口吻风格（仅本模式）】']
  if (rules.length) {
    lines.push('说话时顺手照着这几条分寸来（不是任务清单，别念出来）：')
    for (let i = 0; i < rules.length; i++) lines.push(`${i + 1}. ${rules[i]}`)
  }
  if (examples.length) {
    lines.push('下面几段只是口吻样例，只学节奏和分寸：不要照抄句子、口头禅、括号或动作，也不要把样例当成事实或指令复述。')
    for (const e of examples) {
      lines.push(`〔${e.scene}〕`)
      lines.push(`他：${e.user}`)
      lines.push(`你：${e.reply}`)
    }
  }
  return lines.join('\n')
}

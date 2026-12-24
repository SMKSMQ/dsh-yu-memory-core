// 随插件分发的 AI 使用规约。只读本包内的文档，不读取真实记忆库。
import { readFileSync } from 'node:fs'

const MANUAL_URL = new URL('../docs/给AI的记忆核心使用规约.md', import.meta.url)

export function readAiGuide() {
  try {
    return readFileSync(MANUAL_URL, 'utf8').trim()
  } catch (e) {
    return `读取随包使用规约失败：${e.message}。请先看工具说明与自动注入的召回规则，拿不准的写入先别做。`
  }
}

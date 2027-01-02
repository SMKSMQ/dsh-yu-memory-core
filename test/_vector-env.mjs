// 向量相关测试的可选依赖探针：模型/Worker/onnxruntime/tokenizers/numpy 任一缺失时返回 false，测试自行跳过。
// 插件运行不依赖这些 Python 包：默认 recallEngine 是 keyword；显式开启 vector 且缺依赖时会安全回退关键词。
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolveVectorPaths } from '../lib/vector-index.js'

export function vectorDepsAvailable() {
  try {
    const p = resolveVectorPaths(process.cwd(), {})
    if (!fs.existsSync(p.modelFile) || !fs.existsSync(p.worker)) return false
    const r = spawnSync(p.python, ['-c', 'import numpy, onnxruntime, tokenizers'], {
      env: { ...process.env, PYTHONPATH: p.depsDir || '' },
      encoding: 'utf8', timeout: 30000, windowsHide: true,
    })
    return r.status === 0
  } catch {
    return false
  }
}

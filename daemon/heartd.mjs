#!/usr/bin/env node
// 常驻心跳守护进程入口（最小可靠版 v0.1）
// 部署位置：<数据根>/runtime/heart/daemon/heartd.mjs；默认数据根=自身往上三层（如 D:\yu-memory-beta）。
// 也可：node heartd.mjs --root D:\temp\yu-root [--once] [--force] [--status] [--stop]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureRoot } from '../lib/boundary.js'
import { daemonStatus, acquireDaemonLock, runDaemonTick, pidAlive } from '../lib/heart-daemon.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
function flag(name) { return args.includes(name) }
function opt(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const autoRoot = path.resolve(HERE, '..', '..', '..')
const root = path.resolve(opt('--root') || process.env.YU_MEMORY_ROOT || autoRoot)
const pollMs = Math.max(500, Number(process.env.HEARTD_POLL_MS) || 2000)

if (flag('--help') || flag('-h')) {
  console.log('用法：heartd.mjs [--root <数据根>] [--status | --stop | --once [--force]]')
  console.log('不带开关=常驻运行；--once=只跳一拍后退出（测试/验货用）；--status=看锁与内账；--stop=让正在跑的那个停')
  process.exit(0)
}

if (flag('--status')) {
  console.log(JSON.stringify({ root, ...daemonStatus(root) }, null, 2))
  process.exit(0)
}

if (flag('--stop')) {
  const s = daemonStatus(root)
  if (!s.running) { console.log(JSON.stringify({ root, stopped: false, reason: 'not_running' })); process.exit(0) }
  try { process.kill(s.pid, 'SIGTERM') } catch (e) { console.log(JSON.stringify({ root, stopped: false, pid: s.pid, reason: String(e && e.message || e) })); process.exit(1) }
  // 稍等它释放锁（SIGTERM 在 Windows 上可能直接终止，留下旧锁下次启动会自动清）
  const deadline = Date.now() + 3000
  while (Date.now() < deadline && pidAlive(s.pid)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
  console.log(JSON.stringify({ root, stopped: true, pid: s.pid }))
  process.exit(0)
}

if (flag('--once')) {
  try {
    ensureRoot(root)
    const r = runDaemonTick({ root, force: flag('--force') || flag('--force-tick'), now: new Date() })
    console.log(JSON.stringify({ root, ...r }, null, 2))
    process.exit(0)
  } catch (e) {
    console.error('heartd --once 失败：', e && e.stack || e)
    process.exit(1)
  }
}

ensureRoot(root)
let lock = null
try { lock = acquireDaemonLock(root) } catch (e) {
  if (e && e.code === 'HEARTD_ALREADY_RUNNING') {
    console.error(String(e.message || e)); process.exit(2)
  }
  console.error('heartd 启动失败：', e && e.stack || e); process.exit(1)
}
const errLog = path.join(root, 'heart', 'heartd.err.log')
const log = (s) => console.log(`[${new Date().toISOString()}] ${s}`)
log(`heartd 已启动 pid=${lock.pid} root=${root}`)
let running = true
function shutdown(reason) {
  if (!running) return
  running = false
  try { lock.release() } catch { /* 忽略 */ }
  log(`heartd 退出（${reason}）`)
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('exit', () => { try { lock.release() } catch { /* 忽略 */ } })

function tick() {
  if (!running) return
  try {
    const r = runDaemonTick({ root, now: new Date(), force: false })
    if ((r.action && !String(r.action).startsWith('skipped:')) || (r.receipts && r.receipts.length)) {
      log(`${r.action}${r.receipts && r.receipts.length ? ' receipts=' + r.receipts.map((x) => x.action).join(',') : ''}${r.outbox ? ' outbox=' + r.outbox : ''}`)
    }
  } catch (e) {
    const message = `[${new Date().toISOString()}] ${e && e.stack || e}\n`
    console.error(message.trim())
    try { fs.appendFileSync(errLog, message, 'utf8') } catch { /* 忽略 */ }
  }
}
tick()
const timer = setInterval(tick, pollMs)
// 常驻运行：不 unref，由定时器与信号处理器保持存活。
export { timer }

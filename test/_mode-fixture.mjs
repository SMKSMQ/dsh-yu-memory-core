import { loadCards } from '../lib/retrieve.js'
import { readModeLedgerRows, foldModeLedger, assignModeClassifications } from '../lib/mode-ledger.js'

// 旧测试库没有双模式归属账；钩子现在会按会话模式严格过滤，所以给临时卡补一份
// “全部属于陪伴模式”的测试夹具，不改注册表或生产数据。只补未归类的卡。
export function assignAllCardsMode(root, bucket = 'companion') {
  const { cards, warnings } = loadCards(root)
  if (warnings.length) throw new Error('fixture loadCards warnings: ' + warnings.join('; '))
  const effective = foldModeLedger(readModeLedgerRows(root))
  const items = cards.filter((c) => !effective.has(c.id)).map((c) => ({ cardId: c.id, bucket }))
  if (!items.length) return 0
  assignModeClassifications(root, items, {
    batchId: 'fixture-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    now: new Date().toISOString(),
    actor: 'test-fixture',
    confirmedBy: 'test-fixture',
    reason: 'legacy test fixture: classify temporary cards for mode-aware hook tests',
  })
  return items.length
}

import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'
import type { Sale, SaleLine } from '../db/schema'
import { DEFAULT_SETTINGS } from '../db/settings'
import { receiptRows } from './receipt'

describe('receipt', () => {
  it('prints identical fabric cuts as one row "× 3"', () => {
    const cut = (id: number, count = 3): SaleLine => ({ id, saleId: 'A-1', productId: 1, kind: 'length', entered: [{ unit: 'taung', count }], nameMy: 'ပိုး', unitPriceKs: 8000, pricingUnit: 'gaik', ctRateBp: 0, lineTotalKs: 12000 })
    const lines = [cut(1), cut(2), cut(3), cut(4, 2)]
    const rows = receiptRows(((k: string) => k) as TFunction, 'my', DEFAULT_SETTINGS, { sale: { id: 'A-1', at: 0 } as Sale, lines, payments: [] }, false)
    const texts = rows.map((r) => `${r.left.trim()}|${r.right ?? ''}`)
    expect(texts).toContain('ပိုး|36,000')
    expect(texts).toContain('1 ကိုက် 1 တောင် × 3 @ 8,000/ကိုက်|')
    expect(texts).toContain('1 ကိုက် @ 8,000/ကိုက်|') // a different cut stays its own row
  })
})

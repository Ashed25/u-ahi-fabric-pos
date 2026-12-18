import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { giveBack, lend, listBorrowers, listReturned } from './borrows'
import { db } from './schema'

beforeEach(async () => {
  await db.delete()
  await db.open()
})

async function shirt() {
  const productId = (await db.products.add({ kind: 'piece', nameMy: 'ရှပ်', nameEn: '', active: true, priceKs: 10000, updatedAt: 0 })) as number
  const m = (await db.variants.add({ productId, size: 'M', qty: 5 })) as number
  const l = (await db.variants.add({ productId, size: 'L', qty: 1 })) as number
  return { productId, m, l }
}

describe('borrows', () => {
  it('lending takes pieces out of stock; giving back puts them back', async () => {
    const { productId, m, l } = await shirt()
    await expect(lend({ name: '  ' }, [{ productId, variantId: m, qty: 1, nameMy: 'ရှပ်' }])).rejects.toThrow(/name/)
    await expect(lend({ name: 'x' }, [{ productId, variantId: m, qty: 0, nameMy: 'ရှပ်' }])).rejects.toThrow(/quantity/)
    expect((await db.variants.get(m))!.qty).toBe(5) // failed lend changed nothing

    const [bm] = await lend({ name: ' Ma  Hla ', phone: '09 1' }, [
      { productId, variantId: m, qty: 2, nameMy: 'ရှပ်', sub: 'M' },
      { productId, variantId: l, qty: 1, nameMy: 'ရှပ်', sub: 'L' },
    ])
    await lend({ name: 'ma hla' }, [{ productId, variantId: m, qty: 1, nameMy: 'ရှပ်', sub: 'M' }]) // same person, typed differently
    expect((await db.variants.get(m))!.qty).toBe(2)
    expect((await db.variants.get(l))!.qty).toBe(0)

    const [p] = await listBorrowers()
    expect(p).toMatchObject({ key: 'ma hla', phone: '09 1' })
    expect(p.items.map((b) => b.qty)).toEqual([2, 1, 1])

    await giveBack(bm.id!)
    await expect(giveBack(bm.id!)).rejects.toThrow(/Already/)
    expect((await db.variants.get(m))!.qty).toBe(4)
    expect((await listBorrowers())[0].items).toHaveLength(2)
    expect((await listReturned()).map((b) => b.id)).toEqual([bm.id])
    expect((await db.stockMoves.toArray()).map((x) => [x.reason, x.deltaQty])).toEqual([['borrow', -2], ['borrow', -1], ['borrow', -1], ['borrowBack', 2]])
  })
})

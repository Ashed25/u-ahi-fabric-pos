import 'fake-indexeddb/auto'
import { beforeEach, expect, it } from 'vitest'
import { db } from './schema'
import { loadDemo } from './demo'

beforeEach(async () => {
  await db.delete()
  await db.open()
})

it('seeds the sample products with stock', async () => {
  await loadDemo()
  expect(await db.products.count()).toBe(9)
  expect((await db.barcodes.get('8851234567890'))?.variantId).toBeDefined()
  expect(await db.rolls.count()).toBe(6)
  expect((await db.variants.toArray()).every((v) => v.qty === 10)).toBe(true)
})

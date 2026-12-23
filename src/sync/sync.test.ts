import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'

// Node has no localStorage: a tiny in-memory one for the change queue.
const mem = new Map<string, string>()
;(globalThis as { localStorage?: unknown }).localStorage ??= {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
}

import { addPiece } from '../core/cart'
import { removeBarcode, replaceQuickCutsOnce, saveProduct } from '../db/products'
import { completeSale } from '../db/sales'
import { db } from '../db/schema'
import { getSetting, setSetting } from '../db/settings'
import { becomePrimary, type CloudApi, eraseSales, eraseShopData, pull, push, queueEverything, restoreFromCloud } from './engine'
import { installSyncHooks, queueSize, setDeviceRole } from './queue'
import type { CloudRow } from './rows'

/** In-memory "Supabase": rows go through JSON like over the network; seq increases on every write. api = the shop tablet; as(name) = another device. */
function fakeCloud() {
  let seq = 0
  const rows = new Map<string, CloudRow & { seq: number; device: string }>()
  const as = (device: string): CloudApi => ({
    async upsert(list) {
      for (const r of JSON.parse(JSON.stringify(list)) as CloudRow[]) rows.set(`${r.tbl}|${r.id}`, { ...r, device, seq: ++seq })
    },
    async pull(after, limit, skipOwn) {
      return [...rows.values()].filter((r) => r.seq > after && !(skipOwn && r.device === device)).sort((a, b) => a.seq - b.seq).slice(0, limit)
    },
    async getMeta(id) {
      return rows.get(`_meta|${id}`)?.data as Record<string, unknown> | undefined
    },
    async setMeta(id, data) {
      rows.set(`_meta|${id}`, { tbl: '_meta', id, data, deleted: false, device, seq: ++seq })
    },
  })
  return { rows, api: as('tablet'), as }
}

beforeAll(() => installSyncHooks())
beforeEach(async () => {
  mem.clear()
  setDeviceRole('')
  await db.delete()
  await db.open()
})

const photo = new Blob([new Uint8Array([1, 2, 3, 250])], { type: 'image/jpeg' })

async function shopTabletWithASale() {
  const pid = await saveProduct({ kind: 'piece', nameMy: 'ရှပ်', nameEn: '', active: true, priceKs: 15000, photo, updatedAt: 0 }, [{ productId: 0, size: 'M', qty: 5 }])
  const [v] = await db.variants.toArray()
  await setSetting('shopName', 'ဦးအဟိ အထည်ဆိုင်')
  await completeSale(addPiece([], { productId: pid, variantId: v.id!, nameMy: 'ရှပ်', sub: 'M', unitPriceKs: 15000 }), [{ method: 'cash', amountKs: 15000 }])
  return pid
}

/** Simulate switching to the other device: wipe the local database (the cloud stays). */
async function otherDevice() {
  mem.clear()
  await db.delete()
  await db.open()
}

describe('cloud sync', () => {
  it('every committed change is queued and pushed; device-only settings stay local', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale()
    expect(queueSize()).toBeGreaterThan(5)
    await push(cloud.api)
    expect(queueSize()).toBe(0)
    expect(cloud.rows.get('sales|A-000001')?.data).toMatchObject({ totalKs: 15000 })
    expect(cloud.rows.has('settings|shopName')).toBe(true)
    expect(cloud.rows.has('settings|saleSeq')).toBe(false) // per-device counter
    expect(cloud.rows.has('settings|barcodeSeq')).toBe(false)
    expect((cloud.rows.get('products|1')?.data as { photo: unknown }).photo).toMatchObject({ __blob: 'image/jpeg' })
  })

  it('a laptop restores an exact copy (photos included) and cannot sell', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale()
    await push(cloud.api)

    await otherDevice()
    await setSetting('saleSeq', 99) // the laptop's own counter must survive
    setDeviceRole('viewer')
    await restoreFromCloud(cloud.api)
    const p = (await db.products.get(1))!
    expect(new Uint8Array(await p.photo!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 250]))
    expect((await db.sales.get('A-000001'))?.totalKs).toBe(15000)
    expect(await getSetting('shopName')).toBe('ဦးအဟိ အထည်ဆိုင်')
    expect(await getSetting('saleSeq')).toBe(99)
    const [v] = await db.variants.toArray()
    await expect(completeSale(addPiece([], { productId: 1, variantId: v.id!, nameMy: 'ရှပ်', sub: 'M', unitPriceKs: 15000 }), [{ method: 'cash', amountKs: 15000 }])).rejects.toThrow(/does not sell/)
    await setSetting('lang', 'en') // local preferences are fine
  })

  it('the one-time quick-cut change uploads nothing from a laptop', async () => {
    await saveProduct({ kind: 'length', nameMy: 'ပိတ်', nameEn: '', active: true, priceKs: 3000, updatedAt: 0, quickCuts: [] } as never, [])
    await setSetting('deviceRole', 'viewer')
    mem.clear() // an empty queue, as after a sync
    await replaceQuickCutsOnce()
    expect(queueSize()).toBe(0)
    expect((await db.products.get(1))?.quickCuts).toEqual([])
    expect(localStorage.getItem('u-ahi-quick-cuts-2026-12-22')).toBe('1')
  })

  it('a laptop adds and edits products: new ids and barcodes never clash with the tablet, and they reach the cloud', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale()
    await push(cloud.api)

    await otherDevice()
    const laptop = cloud.as('laptop')
    setDeviceRole('viewer')
    await setSetting('deviceRole', 'viewer')
    await restoreFromCloud(laptop)
    setDeviceRole('') // an audit entry queued before viewers could write: tablet-style id
    await db.audit.put({ id: 1, at: 0, action: 'from-before', entity: 'x' } as never)
    setDeviceRole('viewer')

    const p = (await db.products.get(1))!
    await saveProduct({ ...p, priceKs: 16000 }, await db.variants.toArray())
    const id = await saveProduct({ kind: 'piece', nameMy: 'ဂါဝန်', nameEn: '', active: true, priceKs: 30000, updatedAt: 0 }, [{ productId: 0, size: 'S', qty: 0 }])
    expect(id).toBeLessThan(0)
    expect(String(id).length).toBeLessThanOrEqual(16) // minus + 15 digits: exact in Excel
    const [nv] = await db.variants.where('productId').equals(id).toArray()
    expect(nv.id).toBeLessThan(0)
    const [code] = await db.barcodes.where('productId').equals(id).toArray()
    expect(code.code).toMatch(/^29\d{11}$/)

    await push(laptop)
    expect(queueSize()).toBe(0)
    expect(cloud.rows.get('products|1')?.data).toMatchObject({ priceKs: 16000 })
    expect(cloud.rows.get(`products|${id}`)?.device).toBe('laptop')
    expect(cloud.rows.get(`barcodes|${code.code}`)).toBeTruthy()
    expect(cloud.rows.get('audit|1')?.device).toBe('tablet') // the old local audit row did not overwrite the tablet's
  })

  it('the tablet takes the laptop changes but keeps its own stock count, adding the laptop stock moves', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale() // M: 5 in stock, 1 sold -> 4
    await setSetting('deviceRole', 'primary')
    await push(cloud.api)
    const [v] = await db.variants.toArray()
    expect(v.qty).toBe(4)

    // the laptop saw 5 (before the sale arrived), renames the size and counts 3 more in: row says 8, move says +3
    await cloud.as('laptop').upsert([
      { tbl: 'variants', id: String(v.id), data: { ...v, size: 'L', qty: 8 }, deleted: false },
      { tbl: 'stockMoves', id: '-5', data: { id: -5, at: 1, userId: 1, reason: 'adjust', productId: v.productId, variantId: v.id, deltaQty: 3 }, deleted: false },
      // a new size made on the laptop: its move arrives before its row; the row's 2 already includes it
      { tbl: 'stockMoves', id: '-7', data: { id: -7, at: 1, userId: 1, reason: 'adjust', productId: v.productId, variantId: -6, deltaQty: 2 }, deleted: false },
      { tbl: 'variants', id: '-6', data: { id: -6, productId: v.productId, size: 'S', qty: 2 }, deleted: false },
    ])
    expect(await pull(cloud.api)).toBe(4) // its own rows don't come back
    expect(await db.variants.get(v.id!)).toMatchObject({ size: 'L', qty: 7 })
    expect((await db.variants.get(-6))?.qty).toBe(2)

    await push(cloud.api) // the tablet's count becomes the cloud's
    expect(cloud.rows.get(`variants|${v.id}`)?.data).toMatchObject({ size: 'L', qty: 7 })
    expect(cloud.rows.get(`variants|${v.id}`)?.device).toBe('tablet')
  })

  it('a change not sent yet is not overwritten by an older one from another device', async () => {
    const cloud = fakeCloud()
    const pid = await saveProduct({ kind: 'piece', nameMy: 'ရှပ်', nameEn: '', active: true, priceKs: 15000, updatedAt: 0 }, [{ productId: 0, size: 'M', qty: 0 }])
    await push(cloud.api)
    const p = (await db.products.get(pid))!
    await db.products.update(pid, { priceKs: 17000 }) // not sent yet (no internet)
    await cloud.as('laptop').upsert([{ tbl: 'products', id: String(pid), data: { ...p, priceKs: 16000 }, deleted: false }])
    await pull(cloud.api)
    expect((await db.products.get(pid))?.priceKs).toBe(17000)
    await push(cloud.api)
    expect(cloud.rows.get(`products|${pid}`)?.data).toMatchObject({ priceKs: 17000 })
  })

  it('later changes and deletions reach the viewer with pull', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale()
    await push(cloud.api)
    const code = (await db.barcodes.toArray())[0].code

    // the viewer side, recreated from the cloud
    await otherDevice()
    setDeviceRole('viewer')
    const laptop = cloud.as('laptop')
    await restoreFromCloud(laptop)
    const pulledUpTo = await getSetting('lastPullSeq')

    // the tablet deletes a barcode: its tombstone arrives in the cloud
    await cloud.api.upsert([{ tbl: 'barcodes', id: code, data: null, deleted: true }])
    expect(await pull(laptop)).toBe(1)
    expect(await db.barcodes.get(code)).toBeUndefined()
    expect(await getSetting('lastPullSeq')).toBeGreaterThan(pulledUpTo)
  })

  it('deleting on the tablet sends a tombstone', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale()
    await push(cloud.api)
    const [b] = await db.barcodes.toArray()
    await removeBarcode(b.code)
    await push(cloud.api)
    expect(cloud.rows.get(`barcodes|${b.code}`)).toMatchObject({ deleted: true, data: null })
  })

  it('erasing test data empties the tablet and the cloud, keeps the cloud login, restarts sale numbers', async () => {
    const cloud = fakeCloud()
    await setSetting('cloudEmail', 'shop@example.com')
    await db.parked.add({ at: 1 } as never)
    await shopTabletWithASale()
    await push(cloud.api)

    await eraseShopData()
    await push(cloud.api)
    for (const t of ['products', 'sales', 'users', 'parked'] as const) expect(await db.table(t).count()).toBe(0)
    expect(await getSetting('saleSeq')).toBe(0)
    expect(await getSetting('barcodeSeq')).toBe(1) // never reused
    expect(await getSetting('cloudEmail')).toBe('shop@example.com')
    expect([...cloud.rows.values()].filter((r) => r.tbl !== '_meta' && !r.deleted)).toEqual([])
  })

  it('deleting sales records empties sales here and in the cloud, keeps products, stock and sale numbers', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale()
    await push(cloud.api)

    await eraseSales()
    await push(cloud.api)
    for (const t of ['sales', 'saleLines', 'payments'] as const) expect(await db.table(t).count()).toBe(0)
    expect(await db.products.count()).toBe(1)
    expect((await db.variants.toArray())[0].qty).toBe(4)
    expect(await getSetting('saleSeq')).toBe(1)
    const live = [...cloud.rows.values()].filter((r) => !r.deleted).map((r) => r.tbl)
    expect(live).toContain('products')
    expect(live.filter((t) => ['sales', 'saleLines', 'payments'].includes(t))).toEqual([])
  })

  it('a replacement tablet continues the numbers without gaps', async () => {
    const cloud = fakeCloud()
    await shopTabletWithASale()
    await queueEverything()
    await push(cloud.api)

    await otherDevice() // new tablet
    await restoreFromCloud(cloud.api)
    await becomePrimary(cloud.api, { continueFrom: 'A' })
    expect(await getSetting('saleSeq')).toBe(1)
    expect(await getSetting('barcodeSeq')).toBe(1)
    expect((await cloud.api.getMeta('primary'))?.device).toBe(await getSetting('deviceUuid'))
    const [v] = await db.variants.toArray()
    const { sale } = await completeSale(addPiece([], { productId: 1, variantId: v.id!, nameMy: 'ရှပ်', sub: 'M', unitPriceKs: 15000 }), [{ method: 'cash', amountKs: 15000 }])
    expect(sale.id).toBe('A-000002')
  })
})


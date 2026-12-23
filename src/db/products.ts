import { internalEan13 } from '../core/barcode'
import type { ParsedProduct } from '../core/importer'
import { audit } from './audit'
import { type Barcode, type Product, type Variant, db } from './schema'
import { getSetting, setSetting } from './settings'
import { currentUserId, requireRole } from './users'

/** Stock a new size gets when none is typed: uncounted items stay above 0 after sales, so a downloaded sheet uploads again. */
export const DEFAULT_STOCK = 999

const WRITE_TABLES =() => [db.products, db.variants, db.barcodes, db.settings, db.audit, db.categories, db.stockMoves]

/** Next in-store EAN-13. Must run inside a transaction that includes settings + barcodes. Never reuses a number. */
async function nextInternalCode(): Promise<string> {
  if ((await getSetting('deviceRole')) === 'viewer') {
    // A laptop/phone can't count on the tablet's numbers (they may not have arrived): its own range 29…, random, never one already here.
    let code: string
    do code = internalEan13(1 + Math.floor(Math.random() * 9_999_999_999), '29')
    while (await db.barcodes.get(code))
    return code
  }
  const prefix = await getSetting('barcodePrefix')
  let seq = await getSetting('barcodeSeq')
  let code: string
  do {
    seq += 1
    code = internalEan13(seq, prefix)
  } while (await db.barcodes.get(code)) // skip numbers already taken by an assigned (scanned) code
  await setSetting('barcodeSeq', seq)
  return code
}

async function generateFor(productId: number, variantId?: number) {
  const code = await nextInternalCode()
  await db.barcodes.add({ code, productId, variantId, source: 'generated', createdAt: Date.now() })
  return code
}

/** Every variant (clothes) / every fabric product gets at least one barcode. */
async function ensureBarcodes(p: Product & { id: number }) {
  const codes = await db.barcodes.where('productId').equals(p.id).toArray()
  if (p.kind === 'length') {
    if (!codes.some((b) => b.variantId == null)) await generateFor(p.id)
    return
  }
  const variants = await db.variants.where('productId').equals(p.id).toArray()
  for (const v of variants) if (!codes.some((b) => b.variantId === v.id)) await generateFor(p.id, v.id)
}

async function saveInTx(p: Product, variants: Variant[]): Promise<number> {
  const before = p.id ? await db.products.get(p.id) : undefined
  if (before && before.kind !== p.kind) throw new Error('Product kind cannot change')
  const id = (await db.products.put({ ...p, updatedAt: Date.now() })) as number

  if (p.kind === 'piece') {
    if (variants.length === 0) throw new Error('A clothing product needs at least one variant')
    const keep = new Set(variants.filter((v) => v.id).map((v) => v.id))
    const old = await db.variants.where('productId').equals(id).toArray()
    for (const v of old.filter((v) => !keep.has(v.id))) {
      await db.barcodes.where('variantId').equals(v.id!).delete()
      await db.variants.delete(v.id!)
    }
    for (const v of variants) {
      const vid = (await db.variants.put({ ...v, productId: id })) as number
      // A new size typed with a count is stock coming in; existing sizes change stock only on the stock screen.
      if (!v.id && v.qty > 0) {
        await db.stockMoves.add({ at: Date.now(), userId: currentUserId(), reason: 'receive', productId: id, variantId: vid, deltaQty: v.qty })
        await audit('stock.receivePieces', `variant:${vid}`, { qty: 0 }, { qty: v.qty })
      }
    }
  }
  await ensureBarcodes({ ...p, id })
  await audit(before ? 'product.update' : 'product.create', `product:${id}`, before, { ...p, id })
  return id
}

export async function saveProduct(p: Product, variants: Variant[] = []): Promise<number> {
  await requireRole('manager') // prices: never a seller
  // Callback must be async: a plain arrow returning a promise makes Dexie commit too early.
  return db.transaction('rw', WRITE_TABLES(), async () => await saveInTx(p, variants))
}

export type AssignResult = { ok: true } | { ok: false; taken: Barcode; productName?: string }

/** Link an existing (supplier / pre-printed) barcode. Barcodes are unique across all products. */
export async function assignBarcode(code: string, productId: number, variantId?: number, approvedBy?: number): Promise<AssignResult> {
  await requireRole('manager', approvedBy)
  return db.transaction('rw', [db.barcodes, db.products, db.audit], async () => {
    if (!/^\d{4,}$/.test(code)) throw new Error(`Barcode must be digits: ${code}`)
    const taken = await db.barcodes.get(code)
    if (taken) return { ok: false, taken, productName: (await db.products.get(taken.productId))?.nameMy }
    await db.barcodes.add({ code, productId, variantId, source: 'assigned', createdAt: Date.now() })
    await audit('barcode.assign', `product:${productId}`, undefined, { code, variantId })
    return { ok: true }
  })
}

export async function removeBarcode(code: string) {
  await requireRole('manager')
  return db.transaction('rw', [db.barcodes, db.audit], async () => {
    const b = await db.barcodes.get(code)
    await db.barcodes.delete(code)
    await audit('barcode.remove', `product:${b?.productId}`, b, undefined)
  })
}

/**
 * Deletes a product that was never sold and isn't in a held sale, with its variants, barcodes, rolls and stock moves.
 * Returns false when it has sales history: past sales, returns and reports point at it, so it can only be hidden.
 */
export async function deleteProduct(id: number): Promise<boolean> {
  await requireRole('manager')
  return db.transaction('rw', DELETE_TABLES(), async () => await deleteInTx(id))
}

const DELETE_TABLES = () => [db.products, db.variants, db.barcodes, db.rolls, db.stockMoves, db.saleLines, db.parked, db.audit]

async function deleteInTx(id: number): Promise<boolean> {
  if (await db.saleLines.where('productId').equals(id).count()) return false
  if ((await db.parked.toArray()).some((h) => (h.cart as { productId: number }[]).some((l) => l.productId === id))) return false
  const before = await db.products.get(id)
  await db.rolls.where('productId').equals(id).delete()
  await db.stockMoves.where('productId').equals(id).delete()
  await db.barcodes.where('productId').equals(id).delete()
  await db.variants.where('productId').equals(id).delete()
  await db.products.delete(id)
  await audit('product.delete', `product:${id}`, before, undefined)
  return true
}

/** Deletes a category no product uses (hidden products count). Returns false otherwise. */
export async function deleteCategory(id: number): Promise<boolean> {
  await requireRole('manager')
  return db.transaction('rw', [db.categories, db.products, db.audit], async () => {
    if (await db.products.where('categoryId').equals(id).count()) return false
    const before = await db.categories.get(id)
    await db.categories.delete(id)
    await audit('category.delete', `category:${id}`, before, undefined)
    return true
  })
}

export async function findByBarcode(code: string) {
  const b = await db.barcodes.get(code)
  if (!b) return undefined
  const product = await db.products.get(b.productId)
  if (!product) return undefined
  const variant = b.variantId != null ? await db.variants.get(b.variantId) : undefined
  return { product, variant, barcode: b }
}

async function categoryId(nameMy: string): Promise<number | undefined> {
  if (!nameMy) return undefined
  const found = await db.categories.filter((c) => c.nameMy === nameMy).first()
  if (found) return found.id
  return (await db.categories.add({ nameMy, nameEn: '', sort: await db.categories.count() })) as number
}

/**
 * Import parsed Excel rows in one transaction: all or nothing. Rows with an id update that product
 * (photo, quick cuts and fabric rolls are kept; a piece's stock changes only where the sheet's stock_info differs); the rest are added. Barcodes are generated wherever an item has none.
 * removeMissing (a full downloaded sheet): products and sizes/colours whose rows were deleted are deleted too;
 * a product that was ever sold is hidden instead, so past sales and reports keep pointing at it.
 */
export async function importProducts(items: ParsedProduct[], removeMissing = false): Promise<{ added: number; updated: number; removed: number; hidden: number }> {
  await requireRole('owner')
  return db.transaction('rw', [...WRITE_TABLES(), ...DELETE_TABLES()], async () => {
    let updated = 0
    let removed = 0
    let hidden = 0
    if (removeMissing) {
      const missing = await missingFrom(items)
      for (const v of missing.variants) {
        await db.barcodes.where('variantId').equals(v.id!).delete()
        await db.variants.delete(v.id!)
      }
      for (const p of missing.products) {
        if (await deleteInTx(p.id!)) removed++
        else if (p.active) {
          await db.products.update(p.id!, { active: false, updatedAt: Date.now() })
          await audit('product.update', `product:${p.id}`, p, { ...p, active: false })
          hidden++
        }
      }
    }
    for (const it of items) {
      const before = it.id ? await db.products.get(it.id) : undefined
      if (it.id && !before) throw new Error(`product_id ${it.id} (${it.nameMy}) is not in this shop`)
      if (before && before.kind !== it.kind) throw new Error(`${it.nameMy}: type cannot change`)
      const p: Product = {
        ...(before ?? { quickCuts: it.kind === 'length' ? DEFAULT_QUICK_CUTS : undefined }),
        kind: it.kind,
        nameMy: it.nameMy,
        nameEn: it.nameEn,
        categoryId: await categoryId(it.category),
        costKs: it.costKs,
        active: it.active,
        priceKs: it.priceKs,
        pricingUnit: it.pricingUnit,
        unitPriceKs: it.unitPriceKs,
        widthTenths: it.widthTenths,
        wholesalePriceKs: it.wholesalePriceKs,
        wholesaleMin: it.wholesaleMin,
        resellerPriceKs: 'resellerPriceKs' in it ? it.resellerPriceKs : before?.resellerPriceKs,
        owner: 'owner' in it ? it.owner : before?.owner,
        updatedAt: Date.now(),
      }
      // Assign supplier barcodes first so generated ones are only added where none were given.
      const id = (await db.products.put(p)) as number
      if (it.kind === 'length' && it.barcode) await linkCode(it.barcode, id)
      for (const v of it.variants) {
        const old = v.id ? await db.variants.get(v.id) : undefined
        if (v.id && old?.productId !== id) throw new Error(`variant_id ${v.id} does not belong to ${it.nameMy}`)
        const was = old?.qty ?? 0
        const qty = v.qty ?? (old ? was : DEFAULT_STOCK)
        const vid = (await db.variants.put({ ...(old ?? { productId: id }), qty, size: v.size, colour: v.colour, priceKs: v.priceKs })) as number
        if (qty !== was) {
          await db.stockMoves.add({ at: Date.now(), userId: currentUserId(), reason: 'adjust', note: 'Excel', productId: id, variantId: vid, deltaQty: qty - was })
          await audit('stock.adjust', `variant:${vid}`, { qty: was }, { qty, note: 'Excel' })
        }
        if (v.barcode) await linkCode(v.barcode, id, vid)
      }
      await ensureBarcodes({ ...p, id })
      await audit(before ? 'product.update' : 'product.import', `product:${id}`, before, { ...p, id })
      if (before) updated++
    }
    return { added: items.length - updated, updated, removed, hidden }
  })
}

/** What a full sheet leaves out: products with no row, and sizes/colours of listed products with no row. */
export async function missingFrom(items: ParsedProduct[]) {
  const listed = new Map(items.filter((it) => it.id).map((it) => [it.id!, it]))
  const products = (await db.products.toArray()).filter((p) => !listed.has(p.id!))
  const variants = (await db.variants.toArray()).filter((v) => {
    const it = listed.get(v.productId)
    return it?.kind === 'piece' && !it.variants.some((x) => x.id === v.id)
  })
  return { products, variants }
}

/**
 * Rows without product_id (a sheet kept outside the app) are matched to an existing product by type + name + category,
 * and their sizes/colours by size + colour, so uploading the same sheet again updates instead of duplicating.
 */
export async function matchExisting(items: ParsedProduct[]): Promise<ParsedProduct[]> {
  const [products, variants, categories] = await Promise.all([db.products.toArray(), db.variants.toArray(), db.categories.toArray()])
  const catName = new Map(categories.map((c) => [c.id, c.nameMy.trim()]))
  const sizeKey = (v: { size?: string; colour?: string }) => `${v.size?.trim() ?? ''}|${v.colour?.trim() ?? ''}`
  return items.map((sheet) => {
    // An id from a sheet downloaded before the products were deleted points at nothing: the row is new, matched by name.
    const it = !sheet.id || products.some((p) => p.id === sheet.id) ? sheet : { ...sheet, id: undefined, variants: sheet.variants.map((v) => ({ ...v, id: undefined })) }
    const id = it.id ?? products.find((p) => p.kind === it.kind && p.nameMy.trim() === it.nameMy && (catName.get(p.categoryId) ?? '') === it.category)?.id
    if (!id) return it
    const free = variants.filter((v) => v.productId === id && !it.variants.some((x) => x.id === v.id))
    return {
      ...it,
      id,
      variants: it.variants.map((v) => {
        if (v.id) return v
        const i = free.findIndex((o) => sizeKey(o) === sizeKey(v))
        return i < 0 ? v : { ...v, id: free.splice(i, 1)[0].id }
      }),
    }
  })
}

/** Link a barcode from the sheet; already on this item = nothing to do; on another item = error. */
async function linkCode(code: string, productId: number, variantId?: number) {
  const taken = await db.barcodes.get(code)
  if (taken && taken.productId === productId && taken.variantId === variantId) return
  if (taken) throw new Error(`Barcode already in use: ${code}`)
  await db.barcodes.add({ code, productId, variantId, source: 'assigned', createdAt: Date.now() })
}

// The shop's usual cuts (owner, 2026-12-22); the buttons say them as QUICK_CUT_NAMES in core/length.ts.
export const DEFAULT_QUICK_CUTS = [
  [{ unit: 'taung', count: 2 }, { unit: 'htwa', count: 1 }], // 2တောင့်ထွာ
  [{ unit: 'taung', count: 2 }, { unit: 'htwa', count: 1 }, { unit: 'maik', count: 1 }], // 3တောင် မိုက်လျော့
  [{ unit: 'taung', count: 3 }], // 3တောင်
  [{ unit: 'taung', count: 3 }, { unit: 'maik', count: 1 }], // 3တောင့် 1မိုက်
  [{ unit: 'taung', count: 3 }, { unit: 'htwa', count: 1 }], // 3တောင့်ထွာ
  [{ unit: 'gaik', count: 1 }, { unit: 'taung', count: 1 }, { unit: 'htwa', count: 1 }, { unit: 'maik', count: 1 }], // 2ကိုက်မိုက်လျော့
  [{ unit: 'taung', count: 4 }, { unit: 'maik', count: 1 }], // 4တောင့်1မိုက်
  [{ unit: 'taung', count: 4 }, { unit: 'htwa', count: 1 }], // 4တောင့်ထွာ
]

/** Once per device: every fabric gets the new quick cuts in place of the old ones (owner, 2026-12-22). Synced like any edit. */
export async function replaceQuickCutsOnce() {
  const KEY = 'u-ahi-quick-cuts-2026-12-22'
  if (localStorage.getItem(KEY)) return
  // A laptop/phone gets the tablet's changed fabrics by download: rewriting its own (maybe old) copy would upload that over them.
  if ((await getSetting('deviceRole')) !== 'viewer')
    await db.products.where('kind').equals('length').modify({ quickCuts: DEFAULT_QUICK_CUTS, updatedAt: Date.now() })
  localStorage.setItem(KEY, '1')
}

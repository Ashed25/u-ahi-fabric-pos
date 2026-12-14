import 'fake-indexeddb/auto'
import { beforeEach, expect, it } from 'vitest'
import { parseImport } from '../core/importer'
import { DEFAULT_UNITS } from '../core/units'
import { importProducts, matchExisting, saveProduct } from '../db/products'
import { db } from '../db/schema'
import * as XLSX from 'xlsx'
import ExcelJS from 'exceljs'
import { productRows } from './Import'
import { buildBook, DETAILS, EXAMPLES } from './productSheet'

beforeEach(async () => {
  await db.delete()
  await db.open()
})

it('downloaded sheet uploaded unchanged changes nothing', async () => {
  await saveProduct({ kind: 'piece', nameMy: 'ရှပ်', nameEn: 'Shirt', active: true, priceKs: 15000, costKs: 9000, wholesalePriceKs: 12000, wholesaleMin: 12, resellerPriceKs: 11000, owner: 'Ma', updatedAt: 0 }, [
    { productId: 0, size: 'M', qty: 3 },
    { productId: 0, size: 'XL', priceKs: 16500, qty: 1 },
  ])
  await saveProduct({ kind: 'length', nameMy: 'ပိုး', nameEn: '', active: false, pricingUnit: 'gaik', unitPriceKs: 4000, widthTenths: 584, updatedAt: 0 })
  const snap = async () => ({
    products: (await db.products.toArray()).map(({ updatedAt: _, ...p }) => p),
    variants: await db.variants.toArray(),
    barcodes: (await db.barcodes.toArray()).length,
  })
  const before = await snap()

  const rows = await productRows(DEFAULT_UNITS)
  expect(rows).toHaveLength(3)
  // Through the real file, read the way the Import screen reads it.
  const file = await buildBook(rows, { categories: [] })
  const book = XLSX.read(file)
  const back = XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets[book.SheetNames[0]], { defval: '' })
  const { products, errors } = parseImport(back, DEFAULT_UNITS)
  expect(errors).toEqual([])
  expect(await importProducts(products)).toEqual({ added: 0, updated: 2, removed: 0, hidden: 0 })
  expect(await snap()).toEqual(before)
})

it('sheet without product_id uploaded twice updates instead of duplicating', async () => {
  const rows = [
    { type: 'piece', name_my: 'ပုဆိုး', category: 'ပုဆိုး', price_ks: 16500, size: '', colour: '' },
    { type: 'piece', name_my: 'ရှပ်', category: 'အင်္ကျီ', price_ks: 15000, size: 'M' },
    { type: 'piece', name_my: 'ရှပ်', category: 'အင်္ကျီ', price_ks: 15000, size: 'L' },
    { type: 'length', name_my: 'ပိုး', category: '', price_ks: 4000 },
  ]
  const upload = async (r: Record<string, unknown>[]) => importProducts(await matchExisting(parseImport(r, DEFAULT_UNITS).products))
  expect(await upload(rows)).toMatchObject({ added: 3, updated: 0 })
  expect(await upload([...rows.slice(0, 3), { ...rows[3], price_ks: 4500 }, { type: 'piece', name_my: 'အသစ်', price_ks: 1000 }])).toMatchObject({ added: 1, updated: 3 })
  expect(await db.products.count()).toBe(4)
  expect(await db.variants.count()).toBe(4)
  expect((await db.products.filter((p) => p.nameMy === 'ပိုး').first())?.unitPriceKs).toBe(4500)
})

it('an old downloaded sheet uploads as new products after everything was deleted', async () => {
  const rows = [
    { product_id: 298, variant_id: 412, type: 'piece', name_my: 'ပုဆိုး', price_ks: 27000, barcode: '2000000005225', stock_info: 4 },
    { product_id: 300, type: 'length', name_my: 'ပိုး', price_ks: 4000 },
  ]
  expect(await importProducts(await matchExisting(parseImport(rows, DEFAULT_UNITS).products))).toMatchObject({ added: 2, updated: 0 })
  expect((await db.variants.toArray())[0].qty).toBe(4)
  expect(await db.barcodes.get('2000000005225')).toBeTruthy()
})

it('the template has dropdowns and hints, and its examples upload without errors', async () => {
  const file = await buildBook(EXAMPLES, { categories: ['ပုဆိုး'] }, DETAILS)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(file)
  const ws = wb.getWorksheet('products')!
  expect(ws.getCell('A2').dataValidation).toMatchObject({ type: 'list', formulae: ['lists!$B$1:$B$2'] }) // type: ခု / အလျား
  expect(ws.getCell('D500').dataValidation).toMatchObject({ type: 'list', errorStyle: 'information' }) // category, new ones allowed
  expect(ws.getCell('B2').dataValidation.prompt).toMatch(/မဖြစ်မနေ/)
  expect(wb.getWorksheet('lists')!.getColumn(1).values).toContain('ပိုးထည်') // categories from the rows join the list
  const book = XLSX.read(file)
  const { products, errors } = parseImport(XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { defval: '' }), DEFAULT_UNITS)
  expect(errors).toEqual([])
  expect(products.map((p) => p.kind)).toEqual(['piece', 'length', 'length'])
})

it("a sheet without the owner and reseller columns keeps them; an empty cell clears them", async () => {
  const id = await saveProduct({ kind: "piece", nameMy: "ရှပ်", nameEn: "", active: true, priceKs: 15000, resellerPriceKs: 11000, owner: "Ma", updatedAt: 0 }, [{ productId: 0, size: "M", qty: 0 }])
  const vid = (await db.variants.toArray())[0].id
  const row = { product_id: id, variant_id: vid, type: "piece", name_my: "ရှပ်", price_ks: 16000, size: "M" }
  await importProducts(parseImport([row], DEFAULT_UNITS).products)
  expect(await db.products.get(id)).toMatchObject({ priceKs: 16000, resellerPriceKs: 11000, owner: "Ma" })
  await importProducts(parseImport([{ ...row, owner: "", reseller_price_ks: "" }], DEFAULT_UNITS).products)
  expect(await db.products.get(id)).toMatchObject({ resellerPriceKs: undefined, owner: undefined })
})

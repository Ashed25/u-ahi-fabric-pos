import type { EnteredLength } from './length'
import { type RoundMode, fabricLinePrice } from './pricing'
import { type CtSettings, applyCt } from './tax'

export interface PieceLine {
  key: string
  kind: 'piece'
  productId: number
  variantId: number
  nameMy: string
  sub: string // size · colour
  unitPriceKs: number
  qty: number
  wholesaleKs?: number // product's wholesale price, copied when added
  wholesaleMin?: number // pieces, all sizes/colours together
  wholesale?: boolean // set by applyWholesale
  resellerKs?: number // product's reseller price, copied when added
  reseller?: boolean // set by applyWholesale in reseller mode
}

export interface LengthLine {
  key: string
  kind: 'length'
  productId: number
  nameMy: string
  sub: string // width
  entered: EnteredLength // exactly as the seller built it
  lengthTenths: number
  unitPriceKs: number // price per pricing unit
  pricingUnit: string
  unitTenths: number
  lineTotalKs: number // one cut, already rounded
  qty?: number // identical cuts on one line (missing = 1)
  rollId?: number // roll the seller cut from (default: the open roll)
  remnantPct?: number // remnant sold at % off
  wholeRemnant?: boolean // remnant sold whole at its fixed price
  wholesaleKs?: number // per pricing unit
  wholesaleMin?: number // tenths of an inch, all cuts of the product together
  wholesale?: boolean // set by applyWholesale
  resellerKs?: number // per pricing unit
  reseller?: boolean // set by applyWholesale in reseller mode
}

export type CartLine = PieceLine | LengthLine

export const lineTotal = (l: CartLine) => (l.kind === 'piece' ? l.unitPriceKs * l.qty : l.lineTotalKs * (l.qty ?? 1))

let n = 0
export const newKey = () => `${Date.now().toString(36)}-${(n++).toString(36)}`

/** Scanning the same size/colour again adds to its quantity instead of a new line. */
export function addPiece(lines: CartLine[], item: Omit<PieceLine, 'key' | 'kind' | 'qty'>): CartLine[] {
  const i = lines.findIndex((l) => l.kind === 'piece' && l.variantId === item.variantId)
  if (i === -1) return [...lines, { ...item, kind: 'piece', qty: 1, key: newKey() }]
  // Move it to the end so "remove last" removes what was just scanned.
  const line = lines[i] as PieceLine
  return [...lines.filter((_, j) => j !== i), { ...line, qty: line.qty + 1 }]
}

/**
 * Wholesale: when the cart holds at least the minimum of a product (all sizes/colours added up,
 * or the total length cut), every line of it is priced at the wholesale price. Remnants keep their own price.
 * Reseller mode (owner only): every line with a reseller price gets it, whatever the amount; the rest follow wholesale.
 * Lines keep their retail price in the stored cart; call this to price them.
 */
export function applyWholesale(lines: CartLine[], step: number, mode: RoundMode, reseller = false): CartLine[] {
  const remnant = (l: CartLine) => l.kind === 'length' && !!(l.remnantPct || l.wholeRemnant)
  const asReseller = (l: CartLine) => reseller && !!l.resellerKs && !remnant(l)
  const eligible = (l: CartLine) => !!l.wholesaleKs && !!l.wholesaleMin && !remnant(l) && !asReseller(l)
  const amount = new Map<number, number>()
  for (const l of lines.filter(eligible)) amount.set(l.productId, (amount.get(l.productId) ?? 0) + (l.kind === 'piece' ? l.qty : l.lengthTenths * (l.qty ?? 1)))
  const at = (l: CartLine, unitPriceKs: number, flag: 'wholesale' | 'reseller'): CartLine =>
    l.kind === 'piece'
      ? { ...l, unitPriceKs, [flag]: true }
      : { ...l, unitPriceKs, lineTotalKs: fabricLinePrice(unitPriceKs, l.lengthTenths, l.unitTenths, step, mode), [flag]: true }
  return lines.map((l) => {
    if (asReseller(l)) return at(l, l.resellerKs!, 'reseller')
    if (!eligible(l) || amount.get(l.productId)! < l.wholesaleMin!) return l
    return at(l, l.wholesaleKs!, 'wholesale')
  })
}

/** "Remove last item": one piece or cut off the last line. */
export function removeLast(lines: CartLine[]): CartLine[] {
  const last = lines.at(-1)
  if (!last) return lines
  if ((last.qty ?? 1) > 1) return [...lines.slice(0, -1), { ...last, qty: last.qty! - 1 }]
  return lines.slice(0, -1)
}

export function setQty(lines: CartLine[], key: string, qty: number): CartLine[] {
  return qty <= 0 ? lines.filter((l) => l.key !== key) : lines.map((l) => (l.key === key ? { ...l, qty } : l))
}

export interface Totals {
  subtotalKs: number
  discountKs: number
  ctKs: number
  totalKs: number
}

/** CT applies once on the sale (after discount). When not registered, total = subtotal. */
export function cartTotals(lines: CartLine[], ct: CtSettings, discountKs = 0): Totals {
  const subtotalKs = lines.reduce((s, l) => s + lineTotal(l), 0)
  const t = applyCt(subtotalKs - discountKs, ct)
  return { subtotalKs, discountKs, ctKs: t.ctKs, totalKs: t.totalKs }
}

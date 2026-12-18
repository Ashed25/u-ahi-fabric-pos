import { audit } from './audit'
import { debtorKey } from './debts'
import { type Borrow, db } from './schema'
import { currentUserId } from './users'

export interface LendItem {
  productId: number
  variantId: number
  qty: number
  nameMy: string
  sub?: string
}

export interface Borrower {
  key: string
  name: string // as last typed
  phone?: string
  items: Borrow[] // still out, oldest first
}

const itemText = (b: { nameMy: string; sub?: string; qty: number }) => `${[b.nameMy, b.sub].filter(Boolean).join(' · ')} ×${b.qty}`

/** Lend pieces to someone to try: they leave the stock until given back. */
export async function lend(person: { name: string; phone?: string }, items: LendItem[], userId = currentUserId()): Promise<Borrow[]> {
  const name = person.name.trim().replace(/\s+/g, ' ')
  if (!name) throw new Error('A name is required')
  if (!items.length) throw new Error('Nothing to lend')
  return db.transaction('rw', [db.borrows, db.variants, db.stockMoves, db.audit], async () => {
    const at = Date.now()
    const out: Borrow[] = []
    for (const i of items) {
      if (!Number.isSafeInteger(i.qty) || i.qty <= 0) throw new Error(`Bad quantity ${i.qty}`)
      const v = await db.variants.get(i.variantId)
      if (!v) throw new Error('Variant not found')
      const row: Borrow = { at, userId, name, phone: person.phone?.trim() || undefined, ...i, sub: i.sub || undefined }
      row.id = (await db.borrows.add(row)) as number
      // Like a sale, stock may go below 0 when the count was already off.
      await db.variants.update(v.id!, { qty: v.qty - i.qty })
      await db.stockMoves.add({ at, userId, reason: 'borrow', refId: `borrow:${row.id}`, note: name, productId: i.productId, variantId: i.variantId, deltaQty: -i.qty })
      out.push(row)
    }
    await audit('borrow.out', `borrower:${name}`, undefined, { phone: out[0].phone, items: out.map(itemText) }, userId)
    return out
  })
}

/** The item came back: into stock again. */
export async function giveBack(id: number, userId = currentUserId()) {
  return db.transaction('rw', [db.borrows, db.variants, db.stockMoves, db.audit], async () => {
    const b = await db.borrows.get(id)
    if (!b) throw new Error('Not found')
    if (b.backAt) throw new Error('Already given back')
    const at = Date.now()
    await db.borrows.update(id, { backAt: at, backBy: userId })
    const v = await db.variants.get(b.variantId)
    if (v) await db.variants.update(v.id!, { qty: v.qty + b.qty })
    await db.stockMoves.add({ at, userId, reason: 'borrowBack', refId: `borrow:${id}`, note: b.name, productId: b.productId, variantId: b.variantId, deltaQty: b.qty })
    await audit('borrow.back', `borrower:${b.name}`, undefined, { items: [itemText(b)] }, userId)
  })
}

/** Everyone who still has items out; whoever has had something longest first. */
export async function listBorrowers(): Promise<Borrower[]> {
  const open = (await db.borrows.orderBy('at').toArray()).filter((b) => !b.backAt)
  const people = new Map<string, Borrower>()
  for (const b of open) {
    const key = debtorKey(b.name)
    const p = people.get(key) ?? { key, name: b.name, items: [] }
    p.name = b.name
    p.phone = b.phone ?? p.phone
    p.items.push(b)
    people.set(key, p)
  }
  return [...people.values()]
}

/** Given back, newest first. */
export const listReturned = (limit = 200) =>
  db.borrows
    .orderBy('at')
    .reverse()
    .filter((b) => !!b.backAt)
    .limit(limit)
    .toArray()

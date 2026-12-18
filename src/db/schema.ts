import Dexie, { type EntityTable } from 'dexie'
import type { EnteredLength } from '../core/length'

// All money is integer Ks; all lengths are integer tenths of an inch.

export type Role = 'owner' | 'manager' | 'seller'

export interface Setting {
  key: string
  value: unknown
}

export interface User {
  id?: number
  name: string
  role: Role
  pinHash: string
  salt: string
  active: boolean
  pwHash?: string // owner password (owner area)
  pwSalt?: string
}

export interface Category {
  id?: number
  nameMy: string
  nameEn: string
  sort: number
}

export interface Product {
  id?: number
  kind: 'piece' | 'length'
  nameMy: string
  nameEn: string
  categoryId?: number
  photo?: Blob
  costKs?: number
  active: boolean
  lowStock?: number // pieces, or tenths for fabric
  priceKs?: number // piece
  pricingUnit?: string // length: unit code
  unitPriceKs?: number // length
  widthTenths?: number // length: display only
  quickCuts?: EnteredLength[] // length
  wholesalePriceKs?: number // per piece, or per pricing unit for fabric
  wholesaleMin?: number // pieces (all sizes/colours together), or pricing units for fabric
  resellerPriceKs?: number // owner-only price for resellers, same unit as the price; no minimum
  owner?: string // who owns the stock: reports split profit by this name
  tagged?: boolean // tagging day: label is on the item
  updatedAt: number
}

export interface Variant {
  id?: number
  productId: number
  size?: string
  colour?: string
  priceKs?: number // overrides product price
  qty: number
}

export interface Barcode {
  code: string // primary key -> unique across all products
  productId: number
  variantId?: number
  source: 'generated' | 'assigned'
  createdAt: number
}

export interface Roll {
  id?: number
  productId: number
  startTenths: number
  remainingTenths: number
  status: 'active' | 'remnant' | 'finished'
  remnantPriceKs?: number
  remnantPct?: number
  receivedAt: number
}

export type MoveReason = 'sale' | 'return' | 'receive' | 'adjust' | 'count' | 'waste' | 'borrow' | 'borrowBack'

export interface StockMove {
  id?: number
  at: number
  userId: number
  reason: MoveReason
  note?: string
  refId?: string
  productId: number
  variantId?: number
  rollId?: number
  deltaQty?: number
  deltaTenths?: number
}

export interface Sale {
  id: string // e.g. "A-000123": device prefix + gap-free sequence
  deviceId: string
  seq: number
  at: number
  userId: number
  status: 'completed' | 'void'
  voidReason?: string
  voidBy?: number
  subtotalKs: number
  discountKs: number
  ctKs: number
  totalKs: number
  debtor?: string // set when the customer paid only part: who owes the rest
  debtorPhone?: string
}

export interface SaleLine {
  id?: number
  saleId: string
  productId: number
  variantId?: number
  rollId?: number
  kind: 'piece' | 'length'
  qty?: number
  entered?: EnteredLength // exactly as the seller built it
  lengthTenths?: number
  // snapshots at time of sale
  nameMy: string
  sub?: string // size · colour, or width
  unitPriceKs: number
  pricingUnit?: string
  unitTenths?: number
  ctRateBp: number
  lineTotalKs: number
  remnantPct?: number
  wholeRemnant?: boolean
  costKs?: number // cost of this line at the time of sale (when the product has a cost)
  wholesale?: boolean // sold at the wholesale price
  reseller?: boolean // sold at the reseller price (owner only)
  owner?: string // product's owner at the time of sale
}

/**
 * Money in for a sale (saleId = sale id), or money paid back on a credit note
 * (saleId = credit note id, negative amountKs, with `at`). Method 'credit' = paid with exchange credit (ref = credit note id).
 * A positive payment WITH `at` was paid later against a debt (it counts on the day it was paid).
 */
export interface Payment {
  id?: number
  saleId: string
  method: string
  amountKs: number
  at?: number // payouts and later debt payments only
  ref?: string
  tenderedKs?: number
  changeKs?: number
}

export interface Parked {
  id?: number
  at: number
  userId: number
  cart: unknown
}

export interface CreditNote {
  id: string
  saleId: string
  at: number
  userId: number
  approvedBy: number
  reason: string
  type: 'refund' | 'exchange'
  totalKs: number
}

export interface CreditLine {
  id?: number
  creditId: string
  saleId: string
  saleLineId: number
  qty?: number
  lengthTenths?: number
  toRoll: boolean // fabric: back to roll, or written off
  amountKs: number
}

/** Pieces lent to a customer to try. Out of stock until given back (backAt set). One row per size/colour. */
export interface Borrow {
  id?: number
  at: number
  userId: number
  name: string // who has it, as typed
  phone?: string
  productId: number
  variantId: number
  qty: number
  nameMy: string // snapshot, like sale lines
  sub?: string // size · colour
  backAt?: number
  backBy?: number
}

export interface AuditEntry {
  id?: number
  at: number
  userId?: number
  action: string
  entity: string
  before?: unknown
  after?: unknown
}

export interface OutboxItem {
  id?: number
  table: string
  key: string
  at: number
}

export class PosDB extends Dexie {
  settings!: EntityTable<Setting, 'key'>
  users!: EntityTable<User, 'id'>
  categories!: EntityTable<Category, 'id'>
  products!: EntityTable<Product, 'id'>
  variants!: EntityTable<Variant, 'id'>
  barcodes!: EntityTable<Barcode, 'code'>
  rolls!: EntityTable<Roll, 'id'>
  stockMoves!: EntityTable<StockMove, 'id'>
  sales!: EntityTable<Sale, 'id'>
  saleLines!: EntityTable<SaleLine, 'id'>
  payments!: EntityTable<Payment, 'id'>
  parked!: EntityTable<Parked, 'id'>
  creditNotes!: EntityTable<CreditNote, 'id'>
  creditLines!: EntityTable<CreditLine, 'id'>
  borrows!: EntityTable<Borrow, 'id'>
  audit!: EntityTable<AuditEntry, 'id'>
  outbox!: EntityTable<OutboxItem, 'id'>

  constructor(name = 'u-ahi-pos') {
    super(name)
    this.version(1).stores({
      settings: 'key',
      users: '++id, role',
      categories: '++id, sort',
      products: '++id, kind, categoryId, active',
      variants: '++id, productId',
      barcodes: 'code, productId, variantId',
      rolls: '++id, productId, status',
      stockMoves: '++id, at, productId, rollId, variantId, reason',
      sales: 'id, at, seq, userId, status',
      saleLines: '++id, saleId, productId',
      payments: '++id, saleId, method',
      parked: '++id, at',
      creditNotes: 'id, saleId, at',
      creditLines: '++id, creditId, saleLineId',
      audit: '++id, at, action, entity',
      outbox: '++id, at',
    })
    // v2: find returns by sale
    this.version(2).stores({ creditLines: '++id, creditId, saleId, saleLineId' })
    // v3: find partly-paid sales by who owes
    this.version(3).stores({ sales: 'id, at, seq, userId, status, debtor' })
    // v4: pieces lent out to try
    this.version(4).stores({ borrows: '++id, at' })
  }
}

export const db = new PosDB()

import { useSyncExternalStore } from 'react'
import { db } from '../db/schema'
import { getSetting, setSetting, SHARED_SETTINGS } from '../db/settings'
import { audit } from '../db/audit'
import { requireRole } from '../db/users'
import { enqueue, queueAck, queueSize, queueSnapshot, whileApplying } from './queue'
import { type CloudRow, fromCloud, fromId, isShared, SYNCED, toCloud, toId, VIEWER_WRITABLE } from './rows'
import type { Roll, StockMove } from '../db/schema'

/** What the engine needs from the cloud. The real one is Supabase; tests use an in-memory fake. */
export interface CloudApi {
  upsert(rows: CloudRow[]): Promise<void>
  /** skipOwn: leave out rows this device sent itself. */
  pull(afterSeq: number, limit: number, skipOwn?: boolean): Promise<(CloudRow & { seq: number })[]>
  getMeta(id: string): Promise<Record<string, unknown> | undefined>
  setMeta(id: string, data: Record<string, unknown>): Promise<void>
}

const CHUNK = 200

/** A viewer sends products and stock only. Its audit rows from before it could write have tablet-style ids that would clash. */
const viewerSends = (e: { tbl: string; key: unknown }) =>
  VIEWER_WRITABLE.has(e.tbl) && e.tbl !== 'settings' && !(e.tbl === 'audit' && Number(e.key) > 0)

/** Upload queued changes. Returns how many rows went up. */
export async function push(api: CloudApi): Promise<number> {
  let snap = queueSnapshot()
  if ((await getSetting('deviceRole')) === 'viewer') {
    queueAck(snap.filter((e) => !viewerSends(e)))
    snap = snap.filter(viewerSends)
  }
  let sent = 0
  for (let i = 0; i < snap.length; i += CHUNK) {
    const part = snap.slice(i, i + CHUNK)
    const rows: CloudRow[] = []
    for (const e of part) {
      if (e.tbl === 'settings') {
        const s = await db.settings.get(e.key as string)
        rows.push({ tbl: 'settings', id: toId(e.key), data: s ?? null, deleted: !s })
        continue
      }
      const row = (await db.table(e.tbl).get(e.key as never)) as Record<string, unknown> | undefined
      rows.push({ tbl: e.tbl, id: toId(e.key), data: row ? await toCloud(row) : null, deleted: !row })
    }
    await api.upsert(rows)
    queueAck(part)
    sent += rows.length
  }
  return sent
}

/** Queue every row (first connection, or after a problem): the next pushes send everything. */
export async function queueEverything() {
  for (const tbl of SYNCED) {
    const keys = (await db.table(tbl).toCollection().primaryKeys()) as unknown[]
    for (const k of keys) if (isShared(tbl, k)) enqueue(tbl, k)
  }
}

async function fetchAll(api: CloudApi, after: number, skipOwn = false) {
  const rows: (CloudRow & { seq: number })[] = []
  for (;;) {
    const page = await api.pull(after, 1000, skipOwn)
    if (!page.length) return { rows, after }
    rows.push(...page)
    after = page[page.length - 1].seq
  }
}

const tables = () => SYNCED.map((t) => db.table(t))

/**
 * Stock is counted on each device: every change to it (sale, return, lend, receive, adjust, Excel) writes a stock move.
 * A variant/roll row from another device brings its other fields; its count is this device's own plus the other devices' moves.
 */
const STOCK = { variants: 'qty', rolls: 'remainingTenths' } as const
type StockTbl = keyof typeof STOCK
const isStock = (tbl: string): tbl is StockTbl => tbl in STOCK
const rollStatus = (left: number, s: Roll['status']): Roll['status'] => (left <= 0 ? 'finished' : s === 'finished' ? 'active' : s)
const moveDelta = (tbl: StockTbl, m: StockMove) => (tbl === 'variants' ? m.deltaQty : m.deltaTenths) ?? 0

/** A row new to this device: its count is the sum of the moves that already arrived (later ones are added as they come). */
async function movesTotal(tbl: StockTbl, id: number) {
  const moves = await db.stockMoves.where(tbl === 'variants' ? 'variantId' : 'rollId').equals(id).toArray()
  return moves.reduce((n, m) => n + moveDelta(tbl, m), 0)
}

/** Apply downloaded rows in one transaction. `replace` = this device becomes an exact copy of the cloud. */
async function apply(rows: (CloudRow & { seq: number })[], lastSeq: number, replace: boolean) {
  // Decode photos before the transaction: IndexedDB transactions can't wait for other work.
  const decoded = rows.filter((r) => r.tbl !== '_meta').map((r) => ({ ...r, data: r.deleted || !r.data ? null : fromCloud(r.data as Record<string, unknown>) }))
  // A change made here and not sent yet wins: it goes up next and replaces the cloud copy.
  const pending = new Set(queueSnapshot().map((e) => e.k))
  const recounted: [StockTbl, number][] = []
  await whileApplying(() =>
    db.transaction('rw', tables(), async () => {
      if (replace) {
        for (const t of SYNCED) {
          if (t === 'settings') await db.settings.bulkDelete(SHARED_SETTINGS)
          else await db.table(t).clear()
        }
      }
      for (const r of decoded) {
        if (!(SYNCED as readonly string[]).includes(r.tbl)) continue
        if (r.tbl === 'settings' && !isShared('settings', r.id)) continue
        const key = fromId(r.tbl, r.id)
        if (!replace) {
          if (pending.has(`${r.tbl}\t${JSON.stringify(key)}`)) continue
          if (r.data && isStock(r.tbl)) {
            const f = STOCK[r.tbl]
            const local = (await db.table(r.tbl).get(key)) as Record<string, number> | undefined
            const left = local ? local[f] : await movesTotal(r.tbl, key as number)
            if (left !== r.data[f]) recounted.push([r.tbl, key as number])
            r.data[f] = left
            if (r.tbl === 'rolls') r.data.status = rollStatus(left, r.data.status as Roll['status'])
          }
          if (r.tbl === 'stockMoves' && r.data && !(await db.stockMoves.get(key as number))) {
            const m = r.data as unknown as StockMove
            if (m.variantId != null && m.deltaQty) {
              const v = await db.variants.get(m.variantId)
              if (v) await db.variants.update(v.id!, { qty: v.qty + m.deltaQty })
            }
            if (m.rollId != null && m.deltaTenths) {
              const roll = await db.rolls.get(m.rollId)
              if (roll) {
                const left = roll.remainingTenths + m.deltaTenths
                await db.rolls.update(roll.id!, { remainingTenths: left, status: rollStatus(left, roll.status) })
              }
            }
            if (m.variantId != null) recounted.push(['variants', m.variantId])
            if (m.rollId != null) recounted.push(['rolls', m.rollId])
          }
        }
        if (r.data) await db.table(r.tbl).put(r.data)
        else await db.table(r.tbl).delete(key)
      }
      await setSetting('lastPullSeq', lastSeq)
    }),
  )
  // The shop tablet's count is the one the cloud keeps: send the recounted rows, so a fresh copy (a new laptop) starts right.
  if ((await getSetting('deviceRole')) === 'primary') for (const [t, k] of recounted) if (await db.table(t).get(k)) enqueue(t, k)
}

/** Download what other devices changed since last time. */
export async function pull(api: CloudApi): Promise<number> {
  const { rows, after } = await fetchAll(api, await getSetting('lastPullSeq'), true)
  if (rows.length) await apply(rows, after, false)
  return rows.length
}

/** Replace everything on this device with the cloud copy (laptop setup, or a replacement tablet). */
export async function restoreFromCloud(api: CloudApi): Promise<number> {
  const { rows, after } = await fetchAll(api, 0)
  await apply(rows, after, true)
  return rows.length
}

/**
 * Start fresh (after testing): erase every shop record on this device, held sales and sale/return numbers included.
 * The cloud login, device letter, printers and language stay; barcode numbers keep counting, so a leftover test
 * sticker never scans as a real product. Every erased row is queued first, so the next push
 * deletes it in the cloud too.
 */
export async function eraseShopData() {
  await requireRole('owner')
  await queueEverything()
  await db.transaction('rw', [...tables(), db.parked, db.outbox], async () => {
    for (const t of SYNCED) {
      if (t === 'settings') await db.settings.bulkDelete([...SHARED_SETTINGS, 'saleSeq', 'creditSeq'])
      else await db.table(t).clear()
    }
    await db.parked.clear()
    await db.outbox.clear()
  })
}

/**
 * Delete only the sales records: sales (with their debts), lines, payments, returns and held sales, here and in the cloud.
 * Products, stock and stock history stay (other devices count stock from the moves); sale numbers keep counting,
 * so a stock move's refId never points at a new, unrelated sale.
 */
export async function eraseSales() {
  await requireRole('owner')
  const SALES = ['sales', 'saleLines', 'payments', 'creditNotes', 'creditLines'] as const
  for (const t of SALES) for (const k of (await db.table(t).toCollection().primaryKeys()) as unknown[]) enqueue(t, k)
  await db.transaction('rw', [...SALES.map((t) => db.table(t)), db.parked], async () => {
    for (const t of SALES) await db.table(t).clear()
    await db.parked.clear()
  })
  await audit('sale.erase', 'sales')
}

/** Who is the shop tablet right now. */
export const getPrimary = (api: CloudApi) => api.getMeta('primary')

/**
 * Make this device the shop tablet. When replacing a broken tablet (after restoreFromCloud), it keeps
 * the old tablet's letter and continues its sale / return / barcode numbers without gaps.
 */
export async function becomePrimary(api: CloudApi, opts: { continueFrom?: string } = {}) {
  let uuid = await getSetting('deviceUuid')
  if (!uuid) {
    uuid = crypto.randomUUID()
    await setSetting('deviceUuid', uuid)
  }
  if (opts.continueFrom) await setSetting('devicePrefix', opts.continueFrom)
  const prefix = await getSetting('devicePrefix')
  const sales = await db.sales.filter((s) => s.deviceId === prefix).toArray()
  const saleSeq = Math.max(await getSetting('saleSeq'), ...sales.map((s) => s.seq))
  const creditSeq = Math.max(await getSetting('creditSeq'), ...(await db.creditNotes.toArray()).filter((c) => c.id.startsWith(`CN-${prefix}-`)).map((c) => Number(c.id.slice(-6))))
  const bp = await getSetting('barcodePrefix')
  const generated = (await db.barcodes.filter((b) => b.source === 'generated' && b.code.startsWith(bp)).toArray()).map((b) => Number(b.code.slice(2, 12)))
  const barcodeSeq = Math.max(await getSetting('barcodeSeq'), ...generated)
  await setSetting('saleSeq', saleSeq)
  await setSetting('creditSeq', creditSeq)
  await setSetting('barcodeSeq', barcodeSeq)
  await setSetting('deviceRole', 'primary')
  await api.setMeta('primary', { device: uuid, prefix, at: Date.now() })
  await audit('cloud.primary', 'device', undefined, { device: uuid, prefix })
}

// ---------- Background sync + status for the UI ----------

export type SyncState = 'off' | 'ok' | 'syncing' | 'offline' | 'unreachable' | 'signedOut' | 'notPrimary' | 'error'
export interface SyncStatus {
  state: SyncState
  queued: number
  lastSyncAt: number
  error?: string
}
let status: SyncStatus = { state: 'off', queued: 0, lastSyncAt: 0 }
const listeners = new Set<() => void>()
export function setStatus(patch: Partial<SyncStatus>) {
  status = { ...status, queued: queueSize(), ...patch }
  listeners.forEach((l) => l())
}
export const useSyncStatus = () =>
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => status,
  )

/** Network problem while the browser says it's online: likely the free Supabase project is paused (7 days unused). */
export function classify(e: unknown): SyncState {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 'offline'
  const m = String((e as Error)?.message ?? e)
  if (/fetch|network|load failed|ERR_|timeout/i.test(m)) return 'unreachable'
  if (/JWT|auth|session|401|403/i.test(m)) return 'signedOut'
  return 'error'
}

/** One round: send this device's changes, then take the other devices'. */
export async function syncOnce(api: CloudApi) {
  const role = await getSetting('deviceRole')
  if (!role) return setStatus({ state: 'off' })
  setStatus({ state: 'syncing' })
  try {
    if (role === 'primary') {
      const p = await getPrimary(api)
      if (p && p.device !== (await getSetting('deviceUuid'))) return setStatus({ state: 'notPrimary' })
    }
    await push(api)
    await pull(api)
    const now = Date.now()
    await setSetting('lastSyncAt', now)
    setStatus({ state: 'ok', lastSyncAt: now, error: undefined })
  } catch (e) {
    setStatus({ state: classify(e), error: String((e as Error)?.message ?? e) })
  }
}

import type { Transaction } from 'dexie'
import { db } from '../db/schema'
import { isShared, SYNCED, VIEWER_WRITABLE } from './rows'

/**
 * Change queue: every committed write to a synced table puts "table + key" here (localStorage,
 * written right after the transaction commits). The push reads the row's *current* state, so
 * creates, edits and deletes are all handled the same way.
 */
const KEY = 'u-ahi-sync-queue'
type Queue = Record<string, number> // "tbl\tkeyJSON" -> time queued

function read(): Queue {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Queue
  } catch {
    return {}
  }
}
function write(q: Queue) {
  try {
    localStorage.setItem(KEY, JSON.stringify(q))
  } catch {
    // storage full/blocked: a full upload from the cloud screen re-sends everything
  }
}

export function enqueue(tbl: string, key: unknown) {
  const q = read()
  q[`${tbl}\t${JSON.stringify(key)}`] = Date.now()
  write(q)
}

export function queueSnapshot(): { tbl: string; key: unknown; k: string; at: number }[] {
  return Object.entries(read()).map(([k, at]) => {
    const [tbl, json] = k.split('\t')
    return { tbl, key: JSON.parse(json), k, at }
  })
}

/** Remove what was pushed, unless it changed again meanwhile. */
export function queueAck(done: { k: string; at: number }[]) {
  const q = read()
  for (const d of done) if (q[d.k] === d.at) delete q[d.k]
  write(q)
}

export const queueSize = () => Object.keys(read()).length

// While applying rows downloaded from the cloud, don't queue them again and don't block viewers.
let applying = false
export async function whileApplying<T>(fn: () => Promise<T>): Promise<T> {
  applying = true
  try {
    return await fn()
  } finally {
    applying = false
  }
}

let role: '' | 'primary' | 'viewer' = ''
export const setDeviceRole = (r: typeof role) => {
  role = r
}

// Rows a laptop/phone adds get negative ids; the shop tablet counts 1, 2, 3…, so the two never clash.
// -(random tag·10¹² + ms since 2026): unique on this device; another device needs the same tag and the same ms.
// At most 15 digits, so the id survives a trip through Excel.
const TAG = 100 + Math.floor(Math.random() * 900)
let last = 0
export function viewerId() {
  last = Math.max(last + 1, Date.now() - Date.UTC(2026, 0, 1))
  return -(TAG * 1e12 + last)
}

let installed = false
/** Hook every synced table once at app start. */
export function installSyncHooks() {
  if (installed) return
  installed = true
  for (const tbl of SYNCED) {
    const table = db.table(tbl)
    const guard = () => {
      // A laptop/phone changes products and stock but never sells: sales, returns, lending and users stay on the shop tablet.
      if (role === 'viewer' && !VIEWER_WRITABLE.has(tbl)) throw new Error('This device does not sell (cloud viewer). Sales, returns, lending and users are done on the shop tablet.')
    }
    const after = (trans: Transaction, key: unknown) => {
      if (isShared(tbl, key)) trans.on('complete', () => enqueue(tbl, key))
    }
    const auto = table.schema.primKey.auto
    table.hook('creating', function (key, _obj, trans) {
      if (applying) return
      guard()
      if (key == null && auto && role === 'viewer') key = viewerId() // returned below: Dexie stores the row under it
      if (key != null) after(trans, key)
      else this.onsuccess = (k) => after(trans, k)
      return key
    })
    table.hook('updating', function (_mods, key, _obj, trans) {
      if (applying) return
      guard()
      after(trans, key)
    })
    table.hook('deleting', function (key, _obj, trans) {
      if (applying) return
      guard()
      after(trans, key)
    })
  }
}

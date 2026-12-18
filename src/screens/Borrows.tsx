import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useTranslation } from 'react-i18next'
import { dateKey } from '../core/fy'
import { type LendItem, giveBack, lend, listBorrowers, listReturned } from '../db/borrows'
import { debtorKey } from '../db/debts'
import { findByBarcode } from '../db/products'
import { type Borrow, type Product, type Variant, db } from '../db/schema'
import { useSettings } from '../db/useSettings'
import { subText } from '../ui/format'
import { Btn, Field, Modal, Screen, inputCls } from '../ui/kit'
import { go } from '../ui/router'
import { beepError, beepOk } from '../ui/sound'
import { useScanner } from '../ui/useScanner'
import { PhotoGrid, VariantPick } from './sell/PhotoGrid'

const itemName = (b: { nameMy: string; sub?: string }) => [b.nameMy, b.sub].filter(Boolean).join(' · ')

/** Who has which pieces out to try, and what came back. */
export function Borrows() {
  const { t } = useTranslation()
  const [tab, setTab] = useState<'out' | 'back'>('out')
  const [q, setQ] = useState('')
  const [asking, setAsking] = useState<Borrow>()
  const people = useLiveQuery(listBorrowers, [])
  const returned = useLiveQuery(() => listReturned(), [])
  if (!people || !returned) return null

  const needle = debtorKey(q)
  const match = (b: { name: string; phone?: string }) => !needle || debtorKey(b.name).includes(needle) || !!b.phone?.includes(needle)
  const pieces = people.reduce((s, p) => s + p.items.reduce((n, b) => n + b.qty, 0), 0)
  const days = (at: number) => Math.floor((Date.now() - at) / 86_400_000)

  return (
    <Screen
      title={t('borrow.title')}
      actions={
        <Btn variant="ok" className="min-h-10 px-3 text-base" onClick={() => go('#/borrows/new')}>
          + {t('borrow.lend')}
        </Btn>
      }
    >
      <div className="mx-auto max-w-4xl space-y-3">
        <div className="rounded-3xl bg-sky-100 p-5 text-sky-900">
          <div className="text-xl">{t('borrow.people', { count: people.length })}</div>
          <div className="text-5xl font-bold" data-testid="borrow-pieces">
            {t('borrow.pieces', { count: pieces })}
          </div>
        </div>
        <div className="flex gap-2">
          <Btn variant={tab === 'out' ? 'primary' : 'plain'} onClick={() => setTab('out')}>
            {t('borrow.tabOut')}
          </Btn>
          <Btn variant={tab === 'back' ? 'primary' : 'plain'} onClick={() => setTab('back')}>
            {t('borrow.tabBack')}
          </Btn>
        </div>
        <input className={inputCls} placeholder={t('debt.search')} value={q} onChange={(e) => setQ(e.target.value)} />

        {tab === 'out' && (
          <ul className="space-y-2">
            {!people.some(match) && <p className="text-xl text-slate-500">{t('borrow.none')}</p>}
            {people.filter(match).map((p) => (
              <li key={p.key} className="rounded-2xl border border-slate-200 bg-white p-3" data-testid="borrower">
                <div className="text-2xl font-bold">{p.name}</div>
                {p.phone && (
                  <a className="text-lg text-blue-800 underline" href={`tel:${p.phone}`}>
                    {p.phone}
                  </a>
                )}
                <ul className="mt-2 divide-y divide-slate-100 border-t border-slate-200">
                  {p.items.map((b) => (
                    <li key={b.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-lg">
                      <span className="min-w-0 flex-1">
                        <b>{itemName(b)}</b> ×{b.qty}
                        <span className="block text-base text-slate-600">
                          {dateKey(b.at)} · {days(b.at) ? t('borrow.daysAgo', { count: days(b.at) }) : t('borrow.today')}
                        </span>
                      </span>
                      <Btn variant="plain" className="text-lg" onClick={() => setAsking(b)}>
                        ↩ {t('borrow.giveBack')}
                      </Btn>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}

        {tab === 'back' && (
          <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-white px-3">
            {!returned.some(match) && <p className="py-3 text-xl text-slate-500">{t('borrow.noneBack')}</p>}
            {returned.filter(match).map((b) => (
              <li key={b.id} className="py-2 text-lg">
                <b>{b.name}</b> — {itemName(b)} ×{b.qty}
                <span className="block text-base text-slate-600">
                  {t('borrow.lentOn')} {dateKey(b.at)} · {t('borrow.backOn')} {dateKey(b.backAt!)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {asking && (
        <Modal onClose={() => setAsking(undefined)}>
          <p className="text-2xl">{t('borrow.confirmBack', { name: asking.name })}</p>
          <p className="my-3 text-2xl font-bold">
            {itemName(asking)} ×{asking.qty}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Btn variant="plain" onClick={() => setAsking(undefined)}>
              {t('common.cancel')}
            </Btn>
            <Btn
              variant="ok"
              onClick={async () => {
                await giveBack(asking.id!)
                setAsking(undefined)
              }}
            >
              ✓ {t('borrow.giveBack')}
            </Btn>
          </div>
        </Modal>
      )}
    </Screen>
  )
}

/** Lend: who, then the pieces (scan, or pick by photo). */
export function Lend() {
  const { t } = useTranslation()
  const settings = useSettings()
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [items, setItems] = useState<LendItem[]>([])
  const [grid, setGrid] = useState(false)
  const [variantFor, setVariantFor] = useState<Product>()
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  function add(p: Product, v: Variant) {
    setMsg('')
    setItems((xs) =>
      xs.some((x) => x.variantId === v.id)
        ? xs.map((x) => (x.variantId === v.id ? { ...x, qty: x.qty + 1 } : x))
        : [...xs, { productId: p.id!, variantId: v.id!, qty: 1, nameMy: p.nameMy, sub: subText(t, p, v) || undefined }],
    )
  }

  async function pick(p: Product, v?: Variant) {
    setGrid(false)
    if (p.kind !== 'piece') return setMsg(t('borrow.noFabric'))
    if (v) return add(p, v)
    const vs = await db.variants.where('productId').equals(p.id!).toArray()
    if (vs.length === 1) add(p, vs[0])
    else setVariantFor(p)
  }

  async function onCode(code: string) {
    // A scan while the name or phone box has the cursor also typed the digits there: take them out.
    const strip = (s: string) => (s.endsWith(code) ? s.slice(0, -code.length) : s)
    setName(strip)
    setPhone(strip)
    ;(document.activeElement as HTMLElement | null)?.blur()
    const found = await findByBarcode(code)
    if (!found?.product.active) {
      beepError()
      return setMsg(t('borrow.unknownCode', { code }))
    }
    beepOk()
    await pick(found.product, found.variant)
  }
  useScanner(grid || variantFor ? null : onCode)

  async function save() {
    setBusy(true)
    try {
      await lend({ name, phone }, items)
      go('#/borrows')
    } catch (e) {
      setMsg(String(e))
      setBusy(false)
    }
  }

  if (!settings) return null
  const setQty = (i: number, qty: number) => setItems((xs) => (qty <= 0 ? xs.filter((_, j) => j !== i) : xs.map((x, j) => (j === i ? { ...x, qty } : x))))

  return (
    <Screen title={t('borrow.lendTitle')} back="#/borrows">
      <div className="mx-auto max-w-2xl space-y-4">
        <Field label={t('debt.name')}>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} data-testid="borrow-name" />
        </Field>
        <Field label={t('debt.phone')}>
          <input className={inputCls} inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </Field>

        <div>
          <div className="mb-1 font-bold">{t('borrow.items')}</div>
          <p className="mb-2 text-base text-slate-600">{t('borrow.scanHint')}</p>
          <ul className="space-y-2">
            {items.map((x, i) => (
              <li key={x.variantId} className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white p-2 text-xl">
                <span className="min-w-0 flex-1 font-bold">{itemName(x)}</span>
                <Btn variant="plain" className="w-12 text-2xl" aria-label="−" onClick={() => setQty(i, x.qty - 1)}>
                  −
                </Btn>
                <span className="w-10 text-center text-2xl font-bold tabular-nums">{x.qty}</span>
                <Btn variant="plain" className="w-12 text-2xl" aria-label="+" onClick={() => setQty(i, x.qty + 1)}>
                  +
                </Btn>
              </li>
            ))}
          </ul>
          <Btn variant="plain" className="mt-2 w-full py-3" onClick={() => setGrid(true)}>
            🖼 {t('borrow.addItem')}
          </Btn>
        </div>

        {msg && <p className="rounded-xl bg-amber-100 p-3 text-xl">{msg}</p>}
        <Btn variant="ok" className="w-full py-4 text-2xl" disabled={!name.trim() || !items.length || busy} onClick={save}>
          ✓ {t('borrow.lendSave')}
        </Btn>
      </div>

      {grid && <PhotoGrid settings={settings} title={t('borrow.addItem')} onClose={() => setGrid(false)} onPick={(p) => pick(p)} onCode={onCode} />}
      {variantFor && (
        <VariantPick
          product={variantFor}
          onClose={() => setVariantFor(undefined)}
          onPick={(v) => {
            add(variantFor, v)
            setVariantFor(undefined)
          }}
        />
      )}
    </Screen>
  )
}

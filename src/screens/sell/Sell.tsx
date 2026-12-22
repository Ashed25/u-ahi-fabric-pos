import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useTranslation } from 'react-i18next'
import { looksLikeMisread } from '../../core/barcode'
import { addPiece, applyWholesale, type CartLine, cartTotals, type LengthLine, lineTotal, removeLast, setQty } from '../../core/cart'
import { timeText } from '../../core/fy'
import { formatEntered } from '../../core/length'
import { formatKs } from '../../core/money'
import { assignBarcode, findByBarcode } from '../../db/products'
import { completeSale, parkSale, resumeParked, type SaleOptions } from '../../db/sales'
import { type Product, type Variant, db } from '../../db/schema'
import type { Settings } from '../../db/settings'
import { useSettings } from '../../db/useSettings'
import { Btn, Modal, inputCls, toInt } from '../../ui/kit'
import { roundFraction } from '../../core/pricing'
import { atLeast } from '../../db/users'
import { useSession } from '../../session'
import { SyncBadge } from '../../sync/runner'
import { Photo } from '../../ui/photo'
import { ReceiptModal } from '../../ui/ReceiptModal'
import { go } from '../../ui/router'
import { beepError, beepOk } from '../../ui/sound'
import { useScanner } from '../../ui/useScanner'
import { LengthEntry } from './LengthEntry'
import { Payment } from './Payment'
import { PhotoGrid, VariantPick } from './PhotoGrid'
import { getPendingCredit, lengthLine, pieceItem, setPendingCredit, useStoredCart } from './lines'
import { creditLeft, payOutCredit } from '../../db/returns'

type Flash = { ok: boolean; text: string }
type Done = { saleId: string; practice: boolean; totalKs: number; changeKs: number; owedKs: number; debtor?: string }
/** Why the photo grid is open: to sell an item, or to link an unknown barcode to a product. */
type GridMode = { kind: 'sell' } | { kind: 'assign'; code: string }

export function Sell() {
  const settings = useSettings()
  return settings ? <SellScreen settings={settings} /> : null
}

function SellScreen({ settings }: { settings: Settings }) {
  const { t, i18n } = useTranslation()
  const lang = i18n.language === 'en' ? 'en' : 'my'
  const [lines, setLines] = useStoredCart()
  const [paying, setPaying] = useState(false)
  const [done, setDone] = useState<Done>()
  const [flash, setFlash] = useState<Flash>()
  const [cutFor, setCutFor] = useState<{ product: Product; edit?: LengthLine }>()
  const [grid, setGrid] = useState<GridMode>()
  const [variantFor, setVariantFor] = useState<{ product: Product; assignCode?: string }>()
  const [unknown, setUnknown] = useState<string>()
  const [editKey, setEditKey] = useState<string>()
  const [heldOpen, setHeldOpen] = useState(false)
  const [receipt, setReceipt] = useState<string>()
  const [creditCn, setCreditCn] = useState(getPendingCredit)
  const [cashOut, setCashOut] = useState(false)
  const creditLeftKs = useLiveQuery(async () => (creditCn ? creditLeft(creditCn) : 0), [creditCn])
  const clearCredit = () => {
    setPendingCredit(undefined)
    setCreditCn(undefined)
  }
  // Credit fully used (or paid out): forget it.
  useEffect(() => {
    if (creditCn && creditLeftKs === 0) clearCredit()
  }, [creditCn, creditLeftKs])

  const photos = useLiveQuery(async () => {
    const ps = await db.products.bulkGet([...new Set(lines.map((l) => l.productId))])
    return new Map(ps.filter(Boolean).map((p) => [p!.id!, p!.photo]))
  }, [lines.map((l) => l.productId).join()])
  const held = useLiveQuery(() => db.parked.orderBy('at').toArray(), [])
  const { user, lock, approve } = useSession()
  // Whole-sale discount: anyone selling; recorded in the audit log. % is rounded like fabric prices.
  const [discount, setDiscount] = useState<{ pct?: number; amountKs?: number }>()
  const [discountOpen, setDiscountOpen] = useState(false)
  // Reseller prices: owner only, for this sale; off again when the cart empties or someone else is signed in.
  const [resellerOn, setReseller] = useState(false)
  const reseller = resellerOn && atLeast(user, 'owner')
  const priced = (ls: CartLine[], r = reseller) => applyWholesale(ls, settings.roundStep, settings.roundMode, r)
  const shown = priced(lines) // stored lines keep retail prices; wholesale is worked out from the whole cart
  const subtotalKs = cartTotals(shown, settings.ct).subtotalKs
  const discountKs = !discount ? 0 : discount.pct ? roundFraction(subtotalKs * discount.pct, 100, settings.roundStep, 'nearest') : Math.min(discount.amountKs ?? 0, subtotalKs)
  const totals = cartTotals(shown, settings.ct, discountKs)
  useEffect(() => {
    if (!lines.length) (setDiscount(undefined), setReseller(false))
  }, [lines.length])

  function say(f: Flash) {
    setFlash(f)
    ;(f.ok ? beepOk : beepError)()
  }

  function addVariant(p: Product, v: Variant) {
    setLines((ls) => addPiece(ls, pieceItem(t, p, v)))
    say({ ok: true, text: `${p.nameMy} ${pieceItem(t, p, v).sub}` })
  }

  async function addProduct(p: Product, v?: Variant) {
    if (p.kind === 'length') {
      beepOk()
      return setCutFor({ product: p })
    }
    if (v) return addVariant(p, v)
    const vs = await db.variants.where('productId').equals(p.id!).toArray()
    if (vs.length === 1) addVariant(p, vs[0])
    else setVariantFor({ product: p })
  }

  async function onScan(code: string) {
    if (done) setDone(undefined) // next customer: a scan on the "done" screen starts a new sale
    const found = await findByBarcode(code)
    if (found?.product.active) return addProduct(found.product, found.variant)
    if (looksLikeMisread(code)) return say({ ok: false, text: t('sell.misread') })
    beepError()
    setUnknown(code)
  }
  useScanner(paying ? null : onScan)
  // Choosing by photo sits beside the cart and stays open, so each pick is seen landing in the cart.
  const docked = grid?.kind === 'sell'

  async function linkUnknown(p: Product, v?: Variant) {
    const code = grid?.kind === 'assign' ? grid.code : variantFor?.assignCode
    if (!code) return
    if (p.kind === 'piece' && !v) {
      const vs = await db.variants.where('productId').equals(p.id!).toArray()
      if (vs.length > 1) return setVariantFor({ product: p, assignCode: code })
      v = vs[0]
    }
    setGrid(undefined)
    setVariantFor(undefined)
    const approver = await approve('manager')
    if (!approver) return
    const r = await assignBarcode(code, p.id!, v?.id, approver.id)
    if (!r.ok) return say({ ok: false, text: t('barcode.taken', { code, name: r.productName ?? '?' }) })
    addProduct(p, v)
  }

  async function finish(payments: Parameters<typeof completeSale>[1], creditBackKs: number, debtor?: SaleOptions['debtor']) {
    const r = await completeSale(lines, payments, {
      creditPayout: creditCn && creditBackKs > 0 ? { cnId: creditCn, method: 'cash', amountKs: creditBackKs } : undefined,
      discountKs,
      debtor,
      reseller,
    })
    setDiscount(undefined)
    setPaying(false)
    setLines([])
    setFlash(undefined)
    setDone({
      saleId: r.sale.id, practice: r.practice, totalKs: r.sale.totalKs, changeKs: payments.reduce((s, p) => s + (p.changeKs ?? 0), 0) + creditBackKs,
      owedKs: r.sale.totalKs - payments.reduce((s, p) => s + p.amountKs, 0), debtor: debtor?.name.trim(),
    })
  }

  // Back to a fresh sell screen by itself after a sale.
  useEffect(() => {
    if (!done || receipt) return
    const id = setTimeout(() => setDone(undefined), 20_000)
    return () => clearTimeout(id)
  }, [done, receipt])

  const editing = lines.find((l) => l.key === editKey)

  if (done)
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-green-50 p-6 text-center">
        <div className="text-5xl font-bold text-green-800">✓ {t(done.practice ? 'sell.donePractice' : 'sell.done')}</div>
        {!done.practice && <div className="text-2xl">{t('sell.saleNo', { id: done.saleId })}</div>}
        <div className="text-3xl">
          {t('pay.total')}: <b>{formatKs(done.totalKs)}</b> {t('common.ks')}
        </div>
        {done.owedKs > 0 && (
          <div className="rounded-3xl bg-amber-100 px-10 py-4 text-amber-900" data-testid="done-owed">
            <div className="text-2xl">📒 {t('debt.owedBy', { name: done.debtor })}</div>
            <div className="text-6xl font-bold">{formatKs(done.owedKs)}</div>
          </div>
        )}
        {done.changeKs > 0 && (
          <div className="rounded-3xl bg-white px-10 py-6 shadow">
            <div className="text-3xl">{t('pay.change')}</div>
            <div className="text-8xl font-bold text-green-800">{formatKs(done.changeKs)}</div>
          </div>
        )}
        <div className="flex flex-wrap justify-center gap-4">
          {settings.receiptEnabled && !done.practice && (
            <Btn variant="plain" className="min-h-20 px-8 text-2xl" onClick={() => setReceipt(done.saleId)}>
              🧾 {t('receipt.show')}
            </Btn>
          )}
          <Btn variant="ok" className="min-h-20 px-10 text-3xl" onClick={() => setDone(undefined)}>
            {t('sell.next')}
          </Btn>
        </div>
        {receipt && <ReceiptModal saleId={receipt} settings={settings} copy={false} onClose={() => setReceipt(undefined)} />}
      </div>
    )

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex items-center gap-1.5 bg-blue-900 px-3 py-1.5 text-white shadow">
        <h1 className="min-w-0 flex-1 truncate text-lg font-bold sm:text-xl">{settings.shopName}</h1>
        {lines.length > 0 && (
          <Btn
            variant="plain"
            className="min-h-10 px-3 text-base"
            aria-label={t('sell.hold')}
            onClick={async () => (await parkSale(lines), setLines([]), setFlash({ ok: true, text: t('sell.heldOk') }))}
          >
            ⏸<span className="hidden sm:inline"> {t('sell.hold')}</span>
          </Btn>
        )}
        {(held?.length ?? 0) > 0 && (
          <Btn variant="plain" className="min-h-10 px-3 text-base" onClick={() => setHeldOpen(true)}>
            {t('sell.held', { count: held!.length })}
          </Btn>
        )}
        <SyncBadge />
        <span className="hidden text-base md:inline">👤 {user?.name}</span>
        <Btn variant="plain" className="min-h-10 px-3 text-base" aria-label={t('sell.menu')} onClick={() => go('#/menu')}>
          ☰<span className="hidden sm:inline"> {t('sell.menu')}</span>
        </Btn>
        <Btn variant="plain" className="min-h-10 px-3 text-base" aria-label={t('lock.lock')} onClick={lock}>
          🔒
        </Btn>
      </header>
      {settings.practiceMode && <div className="bg-orange-500 py-2 text-center text-2xl font-bold text-white">{t('sell.practiceBanner')}</div>}
      {settings.deviceRole === 'viewer' && <div className="bg-sky-200 py-2 text-center text-xl">👁 {t('cloud.viewerBanner')}</div>}
      {creditCn && !!creditLeftKs && (
        <div className="flex items-center gap-3 bg-violet-100 px-4 py-2 text-xl text-violet-900" data-testid="credit-banner">
          <span className="flex-1">↩ {t('sell.creditBanner', { amount: formatKs(creditLeftKs), id: creditCn })}</span>
          <Btn variant="plain" onClick={() => setCashOut(true)}>
            {t('sell.creditCashOut')}
          </Btn>
        </div>
      )}
      {cashOut && creditCn && (
        <Modal onClose={() => setCashOut(false)}>
          <BlockScans />
          <p className="mb-4 text-3xl font-bold">{t('sell.creditCashOutConfirm', { amount: formatKs(creditLeftKs ?? 0) })}</p>
          <div className="grid grid-cols-2 gap-3">
            <Btn variant="plain" onClick={() => setCashOut(false)}>
              {t('common.cancel')}
            </Btn>
            <Btn
              variant="ok"
              onClick={async () => {
                const approver = await approve('manager')
                if (!approver) return
                await payOutCredit(creditCn, 'cash', creditLeftKs ?? 0, approver.id)
                setCashOut(false)
                clearCredit()
              }}
            >
              {t('common.ok')}
            </Btn>
          </div>
        </Modal>
      )}

      <div
        className={`grid min-h-0 flex-1 bg-slate-50 ${
          docked
            ? 'grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,3fr)_minmax(0,2fr)_auto] lg:grid-cols-[minmax(0,1fr)_24rem] lg:grid-rows-[minmax(0,1fr)_auto]'
            : 'grid-cols-[minmax(0,1fr)] grid-rows-[1fr_auto] lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-1'
        }`}
        data-side={docked ? undefined : ''}
      >
        {docked && (
          <PhotoGrid docked className="lg:row-span-2" settings={settings} title={t('sell.byPhoto')} onClose={() => setGrid(undefined)} onPick={(p) => addProduct(p)} onCode={onScan} />
        )}
        <section className="flex min-h-0 flex-col">
          <div
            className={`m-3 rounded-xl border border-dashed p-2.5 text-center text-lg font-bold lg:text-xl ${flash ? (flash.ok ? 'border-green-300 bg-green-50 text-green-800' : 'border-red-300 bg-red-50 text-red-800') : 'border-slate-300 bg-white text-slate-500'}`}
            data-testid="scan-area"
          >
            {flash?.text ?? `▮▯▮ ${t('sell.scanHere')}`}
          </div>
          <ul className="mx-3 mb-3 flex-1 divide-y divide-slate-100 overflow-auto rounded-xl bg-white shadow-sm empty:shadow-none" data-testid="cart">
            {shown.map((l) => (
              <li key={l.key} className="flex items-center">
                <button className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left active:bg-slate-50" onClick={() => setEditKey(l.key)}>
                  <Photo blob={photos?.get(l.productId)} className="h-12 w-12 shrink-0 rounded-lg lg:h-14 lg:w-14" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-lg font-bold">{l.nameMy}</span>
                    {l.kind === 'piece' ? (
                      <span className="block text-base text-slate-600">
                        {l.sub} {l.qty > 1 && <b>× {l.qty}</b>}
                        {l.wholesale && <span className="ml-2 text-indigo-700">{t('wholesale.tag')}</span>}
                        {l.reseller && <span className="ml-2 text-indigo-700">{t('reseller.tag')}</span>}
                      </span>
                    ) : (
                      <span className="block text-base text-slate-600">
                        <b>{formatEntered(l.entered, settings.units, lang)}</b> {(l.qty ?? 1) > 1 && <b>× {l.qty}</b>}
                        {(l.remnantPct || l.wholeRemnant) && <span className="ml-2 text-amber-700">✂ {l.remnantPct ? `−${l.remnantPct}%` : t('stock.remnant')}</span>}
                        {l.wholesale && <span className="ml-2 text-indigo-700">{t('wholesale.tag')}</span>}
                        {l.reseller && <span className="ml-2 text-indigo-700">{t('reseller.tag')}</span>}
                      </span>
                    )}
                  </span>
                  <span className="text-xl font-bold tabular-nums">{formatKs(lineTotal(l))}</span>
                </button>
                {/* − / + right on the row: one more or one less, pieces and cuts alike (a whole remnant can't be doubled). */}
                <span className="flex shrink-0 items-center gap-1 pr-2">
                  <Btn
                    variant="plain"
                    className="min-h-12 w-12 px-0 text-3xl"
                    aria-label="−"
                    onClick={() => setLines((ls) => setQty(ls, l.key, (l.qty ?? 1) - 1))}
                  >
                    −
                  </Btn>
                  <Btn
                    variant="plain"
                    className="min-h-12 w-12 px-0 text-3xl"
                    aria-label="+"
                    disabled={l.kind === 'length' && l.wholeRemnant}
                    onClick={() => setLines((ls) => setQty(ls, l.key, (l.qty ?? 1) + 1))}
                  >
                    +
                  </Btn>
                </span>
              </li>
            ))}
          </ul>
        </section>

        <aside className="flex flex-col gap-2 border-t border-slate-200 bg-white p-3 side:gap-3 side:border-l side:border-t-0">
          <div className="rounded-xl bg-slate-900 px-4 py-2 text-right text-white side:py-3">
            <div className="flex items-baseline justify-end gap-3 side:block">
              <span className="text-base text-slate-300">{t('pay.total')}</span>
              <div className="text-4xl font-bold tabular-nums side:text-5xl" data-testid="total">
                {formatKs(totals.totalKs)}
              </div>
            </div>
            {discountKs > 0 && (
              <div className="text-sm text-slate-300" data-testid="discount">
                {t('receipt.discount')} −{formatKs(discountKs)}
                {discount?.pct ? ` (${discount.pct}%)` : ''}
              </div>
            )}
            {totals.ctKs > 0 && <div className="text-sm text-slate-300">{t('receipt.ct')} {formatKs(totals.ctKs)}</div>}
            {reseller && <div className="text-sm text-indigo-300">🤝 {t('reseller.on')}</div>}
          </div>
          <Btn variant="ok" className="min-h-14 text-2xl side:min-h-20 side:text-3xl" disabled={!lines.length} onClick={() => setPaying(true)}>
            {t('sell.pay')}
          </Btn>
          <div className="flex gap-2 side:flex-col side:gap-3">
            <Btn variant="danger" className="min-w-0 flex-1 px-2 text-base side:min-h-14 side:flex-none side:text-lg" disabled={!lines.length} onClick={() => setLines(removeLast(lines))}>
              {t('sell.removeLast')}
            </Btn>
            {!docked && (
              <Btn variant="plain" className="min-w-0 flex-1 px-2 text-base side:min-h-14 side:flex-none side:text-lg" onClick={() => setGrid({ kind: 'sell' })}>
                📷 {t('sell.byPhoto')}
              </Btn>
            )}
            {lines.length > 0 && (
              <Btn variant="plain" className="shrink-0 px-3 text-base side:text-lg" aria-label={t('discount.button')} onClick={() => setDiscountOpen(true)}>
                %<span className="hidden side:inline"> {t('discount.button')}</span>
              </Btn>
            )}
            {atLeast(user, 'owner') && lines.length > 0 && (
              <Btn
                variant={reseller ? 'primary' : 'plain'}
                className="shrink-0 px-3 text-base side:text-lg"
                aria-label={t('reseller.button')}
                aria-pressed={reseller}
                onClick={() => setReseller(!reseller)}
                data-testid="reseller"
              >
                🤝<span className="hidden side:inline"> {t('reseller.button')}</span>
              </Btn>
            )}
          </div>
        </aside>
      </div>

      {discountOpen && (
        <DiscountDialog
          subtotalKs={subtotalKs}
          onClose={() => setDiscountOpen(false)}
          onSet={(d) => {
            setDiscount(d)
            setDiscountOpen(false)
          }}
        />
      )}

      {paying && (
        <Payment
          totalKs={totals.totalKs}
          settings={settings}
          credit={creditCn && creditLeftKs ? { cnId: creditCn, leftKs: creditLeftKs } : undefined}
          onBack={() => setPaying(false)}
          onFinish={finish}
        />
      )}

      {grid?.kind === 'assign' && (
        <PhotoGrid settings={settings} title={t('sell.pickToLink', { code: grid.code })} onClose={() => setGrid(undefined)} onPick={(p) => linkUnknown(p)} />
      )}

      {variantFor && (
        <VariantPick
          product={variantFor.product}
          onClose={() => setVariantFor(undefined)}
          onPick={(v) => (variantFor.assignCode ? linkUnknown(variantFor.product, v) : (setVariantFor(undefined), addVariant(variantFor.product, v)))}
        />
      )}

      {cutFor && (
        <LengthEntry
          product={cutFor.product}
          settings={settings}
          initial={cutFor.edit?.entered}
          initialRollId={cutFor.edit?.rollId}
          onCancel={() => setCutFor(undefined)}
          onOk={(entered, roll, whole) => {
            const line = { ...lengthLine(t, cutFor.product, entered, settings, cutFor.edit?.key, roll, whole), qty: whole ? undefined : cutFor.edit?.qty }
            setLines((ls) => (cutFor.edit ? ls.map((l) => (l.key === line.key ? line : l)) : [...ls, line]))
            say({ ok: true, text: `${cutFor.product.nameMy} ${formatEntered(entered, settings.units, lang)}` })
            setCutFor(undefined)
          }}
        />
      )}

      {unknown && (
        <Modal onClose={() => setUnknown(undefined)}>
          <BlockScans />
          <p className="mb-2 text-3xl font-bold text-red-800">{t('sell.notFound')}</p>
          <p className="mb-4 font-mono text-xl text-slate-600">{unknown}</p>
          <div className="grid gap-3">
            <Btn className="min-h-20 text-2xl" onClick={() => (setUnknown(undefined), setGrid({ kind: 'sell' }))}>
              📷 {t('sell.byPhoto')}
            </Btn>
            <Btn variant="plain" className="text-xl" onClick={() => (setUnknown(undefined), setGrid({ kind: 'assign', code: unknown }))}>
              🔗 {t('sell.linkCode')}
            </Btn>
            <Btn variant="plain" onClick={() => setUnknown(undefined)}>
              {t('sell.ignore')}
            </Btn>
          </div>
        </Modal>
      )}

      {editing && (
        <Modal onClose={() => setEditKey(undefined)}>
          <BlockScans />
          <h2 className="mb-1 text-3xl font-bold">{editing.nameMy}</h2>
          <p className="mb-4 text-xl text-slate-700">{editing.kind === 'piece' ? editing.sub : formatEntered(editing.entered, settings.units, lang)}</p>
          {editing.kind === 'piece' ? (
            <div className="mb-4 flex items-center justify-center gap-4">
              <Btn variant="plain" className="w-24 text-4xl" onClick={() => setLines(setQty(lines, editing.key, editing.qty - 1))}>
                −
              </Btn>
              <span className="w-20 text-center text-5xl font-bold">{editing.qty}</span>
              <Btn variant="plain" className="w-24 text-4xl" onClick={() => setLines(setQty(lines, editing.key, editing.qty + 1))}>
                +
              </Btn>
            </div>
          ) : (
            <Btn
              variant="plain"
              className="mb-4 w-full text-2xl"
              onClick={async () => {
                const p = await db.products.get(editing.productId)
                setEditKey(undefined)
                if (p) setCutFor({ product: p, edit: editing })
              }}
            >
              📏 {t('sell.changeLength')}
            </Btn>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Btn variant="danger" onClick={() => (setLines(lines.filter((l) => l.key !== editing.key)), setEditKey(undefined))}>
              {t('sell.removeLine')}
            </Btn>
            <Btn variant="ok" onClick={() => setEditKey(undefined)}>
              {t('common.ok')}
            </Btn>
          </div>
        </Modal>
      )}

      {heldOpen && (
        <Modal onClose={() => setHeldOpen(false)}>
          <BlockScans />
          <h2 className="mb-4 text-3xl font-bold">{t('sell.heldTitle')}</h2>
          {lines.length > 0 && <p className="mb-3 rounded-xl bg-amber-100 p-3 text-xl">{t('sell.finishFirst')}</p>}
          <div className="grid gap-3">
            {held?.map((h) => {
              const cart = h.cart as CartLine[]
              return (
                <Btn
                  key={h.id}
                  variant="plain"
                  className="flex min-h-20 items-center justify-between text-xl"
                  disabled={lines.length > 0}
                  onClick={async () => {
                    setLines(await resumeParked(h.id!))
                    setHeldOpen(false)
                  }}
                >
                  <span>
                    {timeText(h.at)} · {t('sell.items', { count: cart.length })}
                  </span>
                  <span className="text-2xl">{formatKs(cartTotals(priced(cart, false), settings.ct).totalKs)}</span>
                </Btn>
              )
            })}
          </div>
          <Btn variant="plain" className="mt-4 w-full" onClick={() => setHeldOpen(false)}>
            {t('common.close')}
          </Btn>
        </Modal>
      )}
    </div>
  )
}

function DiscountDialog({ subtotalKs, onSet, onClose }: { subtotalKs: number; onSet: (d?: { pct?: number; amountKs?: number }) => void; onClose: () => void }) {
  const { t } = useTranslation()
  const [amount, setAmount] = useState('')
  const [price, setPrice] = useState('')
  // "Sell for 10,000" = discount the rest. shortcut: with CT added on top (exclusive), CT still comes on top of this price; fine while the shop isn't CT-registered or prices include CT.
  const sellFor = toInt(price)
  const n = sellFor !== undefined ? subtotalKs - sellFor : toInt(amount)
  return (
    <Modal onClose={onClose}>
      <BlockScans />
      <h2 className="mb-4 text-2xl font-bold">% {t('discount.button')}</h2>
      <label className="mb-4 block text-xl">
        {t('discount.sellFor')}
        <input
          className={inputCls}
          inputMode="numeric"
          placeholder={formatKs(subtotalKs)}
          value={price}
          onChange={(e) => (setPrice(e.target.value), setAmount(''))}
          data-testid="sell-for"
        />
      </label>
      {sellFor !== undefined && n! > 0 && n! <= subtotalKs && <p className="-mt-2 mb-4 text-xl font-bold text-green-800">{t('discount.willDiscount', { amount: formatKs(n!) })}</p>}
      <div className="mb-4 grid grid-cols-4 gap-2">
        {[5, 10, 15, 20].map((p) => (
          <Btn key={p} variant="plain" className="text-2xl" onClick={() => onSet({ pct: p })}>
            {p}%
          </Btn>
        ))}
      </div>
      <label className="block text-xl">
        {t('discount.amount')}
        <input className={inputCls} inputMode="numeric" value={amount} onChange={(e) => (setAmount(e.target.value), setPrice(''))} />
      </label>
      <div className="mt-4 grid grid-cols-3 gap-3">
        <Btn variant="plain" onClick={() => onSet(undefined)}>
          {t('discount.none')}
        </Btn>
        <Btn variant="plain" onClick={onClose}>
          {t('common.cancel')}
        </Btn>
        <Btn variant="ok" disabled={!n || n < 0 || n > subtotalKs} onClick={() => onSet({ amountKs: n })}>
          {t('common.ok')}
        </Btn>
      </div>
    </Modal>
  )
}

/** Mounted inside a dialog that doesn't expect scans. */
function BlockScans() {
  useScanner(null)
  return null
}

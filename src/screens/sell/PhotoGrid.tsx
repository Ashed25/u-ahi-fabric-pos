import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useTranslation } from 'react-i18next'
import { type Product, type Variant, db } from '../../db/schema'
import type { Settings } from '../../db/settings'
import { priceText, subText } from '../../ui/format'
import { CameraScan, cameraScanSupported } from '../../ui/CameraScan'
import { Btn, Modal, inputCls } from '../../ui/kit'
import { Photo } from '../../ui/photo'
import { useScanner } from '../../ui/useScanner'

/**
 * For items whose label is missing: pick by picture, by category, or type a name.
 * With onCode, typed barcode digits, the camera reader and the scanner work like a scan.
 * docked: a panel beside the cart that stays open after a pick, instead of a full-screen page.
 */
export function PhotoGrid({
  settings,
  title,
  onPick,
  onClose,
  onCode,
  docked,
  className = '',
}: {
  settings: Settings
  title: string
  onPick: (p: Product) => void
  onClose: () => void
  onCode?: (code: string) => void
  docked?: boolean
  className?: string
}) {
  const { t, i18n } = useTranslation()
  const [cat, setCat] = useState<number>()
  const [q, setQ] = useState('')
  const [camera, setCamera] = useState(false)
  const categories = useLiveQuery(() => db.categories.orderBy('sort').toArray(), [])
  const products = useLiveQuery(() => db.products.filter((p) => p.active).toArray(), [])
  useScanner(onCode ?? null)
  if (!categories || !products) return null
  const needle = q.trim().toLowerCase()
  const isCode = /^\d{4,}$/.test(needle)
  const shown = products
    .filter((p) => cat === undefined || p.categoryId === cat)
    .filter((p) => !needle || isCode || p.nameMy.includes(needle) || p.nameEn.toLowerCase().includes(needle))
    .sort((a, b) => a.nameMy.localeCompare(b.nameMy))
  // Docked beside the cart: compact, so more products fit and the header stays on one line.
  const small = docked ? 'min-h-10 shrink-0 px-3 text-base' : ''

  return (
    <div className={`${docked ? 'flex min-h-0 flex-col border-b border-slate-200 bg-white lg:border-b-0 lg:border-r' : 'fixed inset-0 z-30 flex flex-col bg-white'} ${className}`} data-testid="photo-grid">
      <header className={`flex items-center text-white ${docked ? 'gap-2 bg-slate-700 px-3 py-1.5' : 'gap-3 bg-blue-900 px-4 py-2'}`}>
        <h2 className={`min-w-0 flex-1 truncate font-bold ${docked ? 'text-lg' : 'text-2xl'}`}>{title}</h2>
        {onCode && cameraScanSupported() && (
          <Btn variant="plain" className={small} aria-label={t('camera.button')} onClick={() => setCamera(true)}>
            📷{!docked && ` ${t('camera.button')}`}
          </Btn>
        )}
        <Btn variant="plain" className={small} onClick={onClose}>
          ✕ {t('common.close')}
        </Btn>
      </header>
      <form
        className={`flex gap-2 ${docked ? 'px-2 pt-2' : 'px-3 pt-3'}`}
        onSubmit={(e) => {
          e.preventDefault()
          if (onCode && isCode) {
            onCode(needle)
            setQ('') // ready for the next code
          }
        }}
      >
        <input className={docked ? `${inputCls} py-1.5! text-base!` : inputCls} placeholder={t(onCode ? 'grid.searchOrCode' : 'grid.search')} value={q} onChange={(e) => setQ(e.target.value)} />
        {onCode && isCode && (
          <Btn type="submit" className={small}>
            {t('grid.useCode')}
          </Btn>
        )}
      </form>
      {camera && onCode && <CameraScan onClose={() => setCamera(false)} onCode={onCode} />}
      <div className={docked ? 'flex gap-1.5 overflow-x-auto p-2' : 'flex flex-wrap gap-2 p-3'}>
        <Btn variant={cat === undefined ? 'primary' : 'plain'} className={small} onClick={() => setCat(undefined)}>
          {t('common.all')}
        </Btn>
        {categories.map((c) => (
          <Btn key={c.id} variant={cat === c.id ? 'primary' : 'plain'} className={small} onClick={() => setCat(c.id)}>
            {c.nameMy}
          </Btn>
        ))}
      </div>
      <div
        className={`grid flex-1 auto-rows-min overflow-auto ${docked ? 'grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-2 p-2 pt-0' : 'grid-cols-2 gap-3 p-3 md:grid-cols-4 lg:grid-cols-5'}`}
      >
        {shown.map((p) => (
          <button
            key={p.id}
            className={`flex flex-col overflow-hidden border-2 border-slate-200 text-left active:bg-slate-100 ${docked ? 'rounded-xl' : 'rounded-2xl'}`}
            onClick={() => onPick(p)}
          >
            <Photo blob={p.photo} className="aspect-square w-full" />
            <span className={`px-2 pt-1 font-bold leading-snug ${docked ? 'text-base' : 'text-xl'}`}>{p.nameMy}</span>
            <span className={`px-2 pb-2 text-slate-700 ${docked ? 'text-sm' : 'text-lg'}`}>{priceText(t, p, settings.units, i18n.language)}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

/** Clothes with several sizes/colours: big buttons, one per variant. */
export function VariantPick({ product: p, onPick, onClose }: { product: Product; onPick: (v: Variant) => void; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const variants = useLiveQuery(() => db.variants.where('productId').equals(p.id!).toArray(), [p.id])
  useScanner(null)
  return (
    <Modal onClose={onClose}>
      <h2 className="mb-4 text-3xl font-bold">{p.nameMy}</h2>
      <div className="grid gap-3">
        {variants?.map((v) => (
          <Btn key={v.id} variant="plain" className="flex min-h-20 items-center justify-between text-2xl" onClick={() => onPick(v)}>
            <span>{subText(t, p, v) || p.nameMy}</span>
            <span>{priceText(t, p, [], i18n.language, v)}</span>
          </Btn>
        ))}
      </div>
      <Btn variant="plain" className="mt-4 w-full" onClick={onClose}>
        {t('common.cancel')}
      </Btn>
    </Modal>
  )
}

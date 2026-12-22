import { useTranslation } from 'react-i18next'
import { addUnit, type EnteredLength, formatEntered } from '../core/length'
import type { Unit } from '../core/units'

/** Tap "+ ကိုက်" twice, "+ တောင်" once -> 2 ကိုက် 1 တောင်. Shown the market way (8 မိုက် reads "1 ကိုက်"). */
export function LengthBuilder({ value, onChange, units }: { value: EnteredLength; onChange: (v: EnteredLength) => void; units: Unit[] }) {
  const { t, i18n } = useTranslation()
  const lang = i18n.language === 'en' ? 'en' : 'my'
  const count = (code: string) => value.find((e) => e.unit === code)?.count ?? 0
  return (
    <div>
      <div className="mb-3 rounded-xl bg-slate-100 p-3 text-center">
        <div className="min-h-10 text-3xl font-bold">{value.length ? formatEntered(value, units, lang) : '—'}</div>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-3">
        {/* The shop never cuts by the inch; inch units stay defined so old sales and roll lengths still display. */}
        {units.filter((u) => u.code !== 'inch' && u.code !== 'halfinch').map((u) => (
          <div key={u.code} className="flex items-stretch gap-2">
            <button
              aria-label={`− ${u.nameMy}`}
              className="w-12 shrink-0 rounded-xl border border-slate-300 bg-white text-2xl font-bold shadow-sm disabled:opacity-30 sm:w-14"
              disabled={count(u.code) === 0}
              onClick={() => onChange(addUnit(value, u.code, -1))}
            >
              −
            </button>
            <button
              className="min-w-0 flex-1 whitespace-nowrap rounded-xl bg-blue-800 px-2 text-lg font-bold text-white shadow-sm active:bg-blue-950 sm:text-xl"
              onClick={() => onChange(addUnit(value, u.code, 1))}
            >
              + {lang === 'my' ? u.nameMy : u.nameEn}
              {count(u.code) > 0 && <span className="ml-2 rounded-full bg-white px-2 text-blue-900">{count(u.code)}</span>}
            </button>
          </div>
        ))}
        {/* The shop's common cuts, added like the unit buttons. */}
        {units.some((u) => u.code === 'maik') &&
          ([7, 3] as const).map((n) => (
            <button
              key={n}
              className="min-h-12 min-w-0 rounded-xl bg-blue-800 px-2 text-lg font-bold text-white shadow-sm active:bg-blue-950 sm:text-xl"
              onClick={() => onChange(addUnit(value, 'maik', n))}
            >
              + {t(n === 7 ? 'unit.maik7' : 'unit.maik3')}
            </button>
          ))}
      </div>
    </div>
  )
}

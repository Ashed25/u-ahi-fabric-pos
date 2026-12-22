import { type Unit, unitByCode } from './units'

/** A length exactly as the seller built it, e.g. 3 taung or 2 gaik 1 htwa 1 maik. Order is preserved. */
export type EnteredLength = { unit: string; count: number }[]
export type Lang = 'my' | 'en'

export function toTenths(entered: EnteredLength, units: Unit[]): number {
  return entered.reduce((sum, e) => sum + unitByCode(units, e.unit).tenths * e.count, 0)
}

/** +/- button: change one unit's count, keeping the seller's order; drops units that reach 0. */
export function addUnit(entered: EnteredLength, unit: string, delta: number): EnteredLength {
  const i = entered.findIndex((e) => e.unit === unit)
  if (i === -1) return delta > 0 ? [...entered, { unit, count: delta }] : entered
  const count = entered[i].count + delta
  return count > 0
    ? entered.map((e, j) => (j === i ? { unit, count } : e))
    : entered.filter((_, j) => j !== i)
}

const name = (u: Unit, lang: Lang) => (lang === 'my' ? u.nameMy : u.nameEn)

const plain = (entered: EnteredLength, units: Unit[], lang: Lang) => entered.map((e) => `${e.count} ${name(unitByCode(units, e.unit), lang)}`).join(' ')

const MARKET = ['gaik', 'taung', 'htwa', 'maik']

/**
 * How the market says a length, largest units first (owner, 2026-12-22):
 * 2 မိုက် = 1 ထွာ, 2 ထွာ = 1 တောင်, 2 တောင် = 1 ကိုက်, 7 မိုက် = "တကိုက်မိုက်လျော့" (1 ကိုက် + 7 မိုက် = "2 ကိုက်မိုက်လျော့"),
 * and 3 မိုက် = "တတောင်မိုက်လျော့" (1 ကိုက် + 3 မိုက် = "1 ကိုက် တတောင်မိုက်လျော့").
 * Undefined when the length can't be said exactly in these units (e.g. an inch is left over).
 */
function marketName(tenths: number, units: Unit[], lang: Lang): string | undefined {
  const parts = breakdown(tenths, units.filter((u) => MARKET.includes(u.code)))
  if (!parts.length || toTenths(parts, units) !== tenths) return
  const count = (code: string) => parts.find((e) => e.unit === code)?.count ?? 0
  if (count('taung') && count('htwa') && count('maik')) {
    const n = count('gaik') + 1
    return lang === 'my' ? `${n === 1 ? 'တ' : `${n} `}ကိုက်မိုက်လျော့` : `${n} yd less 1 maik`
  }
  if (count('htwa') && count('maik')) {
    const yards = count('gaik') ? `${plain([{ unit: 'gaik', count: count('gaik') }], units, lang)} ` : ''
    return yards + (lang === 'my' ? 'တတောင်မိုက်လျော့' : '1 taung less 1 maik')
  }
  return plain(parts, units, lang)
}

/** A cut as the market says it ("8 မိုက်" shows as "1 ကိုက်"); old cuts with inches show as entered. */
export function formatEntered(entered: EnteredLength, units: Unit[], lang: Lang = 'my'): string {
  return (entered.every((e) => MARKET.includes(e.unit)) && marketName(toTenths(entered, units), units, lang)) || plain(entered, units, lang)
}

// Quick-cut buttons say these lengths (tenths of an inch) as the shop does, in တောင် (owner, 2026-12-22).
const QUICK_CUT_NAMES: Record<number, string> = {
  450: '2တောင့်ထွာ',
  495: '3တောင် မိုက်လျော့',
  540: '3တောင်',
  585: '3တောင့် 1မိုက်',
  630: '3တောင့်ထွာ',
  675: '2ကိုက်မိုက်လျော့',
  765: '4တောင့်1မိုက်',
  810: '4တောင့်ထွာ',
}

/** A quick-cut button's text; receipts and the cart keep formatEntered. */
export function quickCutName(entered: EnteredLength, units: Unit[], lang: Lang = 'my'): string {
  return (lang === 'my' && QUICK_CUT_NAMES[toTenths(entered, units)]) || formatEntered(entered, units, lang)
}

/** Largest-units-first breakdown. A remainder under ½" is dropped. */
export function breakdown(tenths: number, units: Unit[]): EnteredLength {
  const out: EnteredLength = []
  let left = tenths
  for (const u of [...units].sort((a, b) => b.tenths - a.tenths)) {
    const count = Math.floor(left / u.tenths)
    if (count > 0) {
      out.push({ unit: u.code, count })
      left -= count * u.tenths
    }
  }
  return out
}

/** For lengths with no entered form (roll stock): the market name when exact, else every unit. */
export function formatLargestFirst(tenths: number, units: Unit[], lang: Lang = 'my'): string {
  const parts = breakdown(tenths, units)
  return marketName(tenths, units, lang) ?? (parts.length ? plain(parts, units, lang) : '0')
}

/** 764 -> "76.4", 540 -> "54" */
export function formatInches(tenths: number): string {
  const sign = tenths < 0 ? '-' : ''
  const t = Math.abs(tenths)
  const whole = Math.floor(t / 10)
  const frac = t % 10
  return sign + (frac ? `${whole}.${frac}` : `${whole}`)
}

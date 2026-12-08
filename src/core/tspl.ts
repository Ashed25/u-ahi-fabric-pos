import { packBits } from './escpos'

// calibration: gap between die-cut labels (BLIVO 40×30 ≈ 2 mm). Labels drifting a little further each time → adjust.
const GAP_MM = 2
// calibration: TSPL BITMAP prints a dot where the bit is 0, so our 1 = black bits are inverted. Label comes out as a negative → set false.
const INVERT = true

const ascii = (s: string) => new TextEncoder().encode(s)

// calibration: print speed in inches/second, set by us so we know how long each label takes.
// Labels still stop after ~25 in a row → lower to 1.5; printing pauses between labels and it's too slow → try 3.
const SPEED_IPS = 2

/** TSPL job setup, sent once before the labels: label size, gap, speed, orientation. */
export const tsplSetup = (wMm: number, hMm: number) =>
  ascii(`SIZE ${wMm} mm,${hMm} mm\r\nGAP ${GAP_MM} mm,0 mm\r\nSPEED ${SPEED_IPS}\r\nDIRECTION 1\r\nREFERENCE 0,0\r\n`)

/**
 * How long one label takes to come out, plus 25% spare. The printer's memory holds only ~20–30 label pictures:
 * sending faster than it prints overflows it and it stops, so each label waits at least this long.
 */
export const tsplLabelMs = (hMm: number) => Math.ceil((((hMm + GAP_MM) / (SPEED_IPS * 25.4)) * 1000) * 1.25)

/** One label: clear, the whole label as a 1-bit bitmap at 0,0, print it. */
export function tsplLabel(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array<ArrayBuffer> {
  const bits = packBits(rgba, width, height)
  if (INVERT) for (let i = 0; i < bits.length; i++) bits[i] ^= 0xff
  const head = ascii(`CLS\r\nBITMAP 0,0,${width / 8},${height},0,`)
  const tail = ascii('\r\nPRINT 1,1\r\n')
  const out = new Uint8Array(head.length + bits.length + tail.length)
  out.set(head)
  out.set(bits, head.length)
  out.set(tail, head.length + bits.length)
  return out
}

import { expect, it } from 'vitest'
import { split2 } from './labelImage'

// 1 unit per character, so `max` is "characters per line".
const g = { measureText: (s: string) => ({ width: s.length }) as TextMetrics }

it('long label names break between words onto a second line', () => {
  expect(split2(g, 'Cotton print blue flowers', 14)).toEqual(['Cotton print', 'blue flowers'])
  expect(split2(g, 'Short', 14)).toEqual(['Short', ''])
  // one word longer than the line breaks between letters
  expect(split2(g, 'ABCDEFGHIJ KL', 6)).toEqual(['ABCDEF', 'GHIJ KL'])
})

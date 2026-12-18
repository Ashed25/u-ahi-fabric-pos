import { expect, test } from '@playwright/test'
import { nav, scan, start } from './helpers'

const SHIRT_M = '2000000000015' // demo shirt

test('lend a shirt to try; it leaves stock and comes back', async ({ page }) => {
  await start(page)
  await nav(page, '#/borrows')
  await expect(page.getByTestId('borrow-pieces')).toContainText('0')

  await page.getByRole('button', { name: /ငှားမည်/ }).click()
  await page.getByTestId('borrow-name').fill('Ma Hla')
  await scan(page, SHIRT_M) // cursor still in the name box
  await scan(page, SHIRT_M)
  await expect(page.getByText('2', { exact: true })).toBeVisible()
  await expect(page.getByTestId('borrow-name')).toHaveValue('Ma Hla') // the scan didn't type into the name
  await page.getByRole('button', { name: /ပြီးပြီ — ငှားမည်/ }).click()

  await expect(page).toHaveURL(/#\/borrows$/)
  await expect(page.getByTestId('borrow-pieces')).toContainText('2')
  await expect(page.getByTestId('borrower')).toContainText('Ma Hla')

  await page.getByTestId('borrower').getByRole('button', { name: /ပြန်ရပြီ/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: /ပြန်ရပြီ/ }).click()
  await expect(page.getByTestId('borrow-pieces')).toContainText('0')
  await page.getByRole('button', { name: 'ပြန်ရပြီး' }).click()
  await expect(page.getByText(/Ma Hla/)).toBeVisible()
})

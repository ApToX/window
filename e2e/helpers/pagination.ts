import { expect, type Page } from '@playwright/test';
import { PAGINATION_SELECTORS } from '../object-repository/selectors/pagination-selectors';

/** Picks how many rows the page's table shows, and waits until that page is rendered. */
export async function showRowsPerPage(page: Page, rows: number): Promise<void> {
  // The page's main table is the first paged one; a dialog's table has its own pagination later.
  const rowsPerPage = page.getByRole('combobox').first();
  await rowsPerPage.click();
  await page
    .getByRole('option', { name: PAGINATION_SELECTORS.ROWS_PER_PAGE_OPTION(rows), exact: true })
    .click();
  await expect(rowsPerPage).toHaveText(String(rows));
  // The new page is fetched and rendered once the network is quiet (refreshes are 10 s apart).
  await page.waitForLoadState('networkidle');
}

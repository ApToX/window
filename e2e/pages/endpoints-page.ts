import { expect, type Locator, type Page } from '@playwright/test';
import { refreshUntilPasses } from '../helpers/eventually';
import { showRowsPerPage } from '../helpers/pagination';
import { ENDPOINTS_PAGE_SELECTORS as SELECTORS } from '../object-repository/selectors/endpoints-page-selectors';
import { PAGINATION_SELECTORS } from '../object-repository/selectors/pagination-selectors';

/** The Endpoints tab and its threats dialog. Rows are found by UUID; new reporters sort first. */
export class EndpointsPage {
  readonly tab: Locator;
  readonly heading: Locator;
  readonly table: Locator;
  readonly refreshButton: Locator;
  readonly threatsSortButton: Locator;
  readonly threatsColumnHeader: Locator;
  readonly threatsDialog: Locator;
  readonly threatsDialogCloseButton: Locator;
  /** Body rows of the threats dialog's table, one per threat on the current page. */
  readonly threatsTableRows: Locator;
  readonly threatsNextPageButton: Locator;

  constructor(readonly page: Page) {
    this.tab = page.getByRole('tab', { name: SELECTORS.TAB });
    this.heading = page.getByRole('heading', { name: SELECTORS.HEADING });
    this.table = page.getByRole('table', { name: SELECTORS.TABLE });
    this.refreshButton = page.getByRole('button', { name: SELECTORS.REFRESH_BUTTON });
    this.threatsSortButton = page.getByRole('button', {
      name: SELECTORS.THREATS_SORT_BUTTON,
      exact: true,
    });
    this.threatsColumnHeader = page.getByRole('columnheader', {
      name: SELECTORS.THREATS_COLUMN_HEADER,
    });
    this.threatsDialog = page.getByRole('dialog', { name: SELECTORS.THREATS_DIALOG });
    this.threatsDialogCloseButton = this.threatsDialog.getByRole('button', {
      name: SELECTORS.THREATS_DIALOG_CLOSE_BUTTON,
    });
    this.threatsTableRows = page
      .getByRole('table', { name: SELECTORS.THREATS_TABLE })
      .locator('tbody tr');
    this.threatsNextPageButton = this.threatsDialog.getByRole('button', {
      name: PAGINATION_SELECTORS.NEXT_PAGE_BUTTON,
    });
  }

  /** Loads the app and opens this tab. */
  async goto(): Promise<void> {
    await this.page.goto('/');
    await this.openTab();
  }

  /** Switches to this tab from another one, without reloading the app. */
  async openTab(): Promise<void> {
    await this.tab.click();
    await this.isDisplayed();
  }

  async isDisplayed(): Promise<void> {
    await expect(this.heading).toBeVisible();
  }

  /** Clicks Refresh and re-checks `assertion` until it passes, instead of waiting for polling. */
  eventually(assertion: () => Promise<void>, timeout?: number): Promise<void> {
    return refreshUntilPasses(this.refreshButton, assertion, timeout);
  }

  row(endpointUuid: string): Locator {
    return this.table
      .getByRole('row')
      .filter({ has: this.page.getByText(endpointUuid, { exact: true }) });
  }

  /** The state cell; its text starts with the state, followed by the connection icon's title. */
  stateOf(endpointUuid: string): Locator {
    return this.row(endpointUuid).getByRole('cell').nth(SELECTORS.STATE_CELL_INDEX);
  }

  nextExpectedOf(endpointUuid: string): Locator {
    return this.row(endpointUuid).getByRole('cell').nth(SELECTORS.NEXT_EXPECTED_CELL_INDEX);
  }

  connectedIcon(endpointUuid: string): Locator {
    return this.row(endpointUuid).getByRole('img', { name: SELECTORS.CONNECTED_ICON });
  }

  threatsButton(endpointUuid: string, threatsCount: number): Locator {
    return this.row(endpointUuid).getByRole('button', {
      name: SELECTORS.THREATS_BUTTON(threatsCount),
    });
  }

  scanButton(endpointUuid: string): Locator {
    return this.row(endpointUuid).getByRole('button', {
      name: SELECTORS.SCAN_BUTTON(endpointUuid),
    });
  }

  /** A threat's row in the open threats dialog. */
  threatRow(hash: string): Locator {
    return this.threatsDialog.getByRole('row').filter({ hasText: hash });
  }

  async requestScan(endpointUuid: string): Promise<void> {
    await this.scanButton(endpointUuid).click();
  }

  async showRowsPerPage(rows: number): Promise<void> {
    await showRowsPerPage(this.page, rows);
  }

  async sortByThreats(): Promise<void> {
    await this.threatsSortButton.click();
  }

  async openThreats(endpointUuid: string): Promise<void> {
    await this.row(endpointUuid)
      .getByRole('button', { name: SELECTORS.ANY_THREATS_BUTTON })
      .click();
    await expect(this.threatsDialog).toBeVisible();
  }

  async closeThreats(): Promise<void> {
    await this.threatsDialogCloseButton.click();
  }

  /** Picks how many threats the open dialog shows, and waits until that many rows are rendered. */
  async showThreatsPerPage(rows: number): Promise<void> {
    await this.threatsDialog.getByRole('combobox').click();
    await this.page
      .getByRole('option', { name: PAGINATION_SELECTORS.ROWS_PER_PAGE_OPTION(rows), exact: true })
      .click();
    await expect(this.threatsTableRows).toHaveCount(rows);
  }

  async showNextThreatsPage(): Promise<void> {
    await this.threatsNextPageButton.click();
  }

  /** Hovers the first threat's detection time, which opens its exact-time tooltip. */
  async hoverFirstThreatTime(): Promise<void> {
    await this.threatsTableRows.first().locator('time').first().hover();
  }
}

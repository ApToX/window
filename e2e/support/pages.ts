import { expect, type Locator, type Page } from '@playwright/test';

/** The endpoints tab. Rows are found by UUID; newly reporting endpoints sort first. */
export class EndpointsPage {
  constructor(readonly page: Page) {}

  async goto(): Promise<void> {
    await this.page.goto('/');
    await this.page.getByRole('tab', { name: 'Endpoints' }).click();
    await expect(this.page.getByRole('heading', { name: 'Endpoints' })).toBeVisible();
  }

  /** Clicks Refresh and re-checks `assertion` until it passes, instead of waiting for polling. */
  eventually(assertion: () => Promise<void>, timeout?: number): Promise<void> {
    return eventually(this.page, assertion, timeout);
  }

  row(uuid: string): Locator {
    return this.page
      .getByRole('table', { name: 'Endpoints' })
      .getByRole('row')
      .filter({ has: this.page.getByText(uuid, { exact: true }) });
  }

  /** The state cell; its text starts with the state, followed by the connection icon's title. */
  stateOf(uuid: string): Locator {
    return this.row(uuid).getByRole('cell').nth(1);
  }

  nextExpectedOf(uuid: string): Locator {
    return this.row(uuid).getByRole('cell').nth(3);
  }

  connectedIcon(uuid: string): Locator {
    return this.row(uuid).getByRole('img', { name: 'Connected over TCP' });
  }

  /** The threat count button, named after the count it shows ("Show 1 threat"). */
  threatsButton(uuid: string, threatsCount: number): Locator {
    let name = `Show ${threatsCount} threats`;
    if (threatsCount === 0) {
      name = 'Show threats';
    } else if (threatsCount === 1) {
      name = 'Show 1 threat';
    }
    return this.row(uuid).getByRole('button', { name });
  }

  async openThreats(uuid: string): Promise<Locator> {
    await this.row(uuid)
      .getByRole('button', { name: /threat/ })
      .click();
    const dialog = this.page.getByRole('dialog', { name: /Detected threats/ });
    await expect(dialog).toBeVisible();
    return dialog;
  }

  scanButton(uuid: string): Locator {
    return this.row(uuid).getByRole('button', { name: `Scan ${uuid}` });
  }

  async requestScan(uuid: string): Promise<void> {
    await this.scanButton(uuid).click();
  }
}

/** The malicious hashes tab. */
export class MaliciousHashesPage {
  constructor(readonly page: Page) {}

  async goto(): Promise<void> {
    await this.page.goto('/');
    await this.page.getByRole('tab', { name: 'Malicious hashes' }).click();
    await expect(this.page.getByRole('heading', { name: 'Malicious hashes' })).toBeVisible();
  }

  /** Clicks Refresh and re-checks `assertion` until it passes, instead of waiting for polling. */
  eventually(assertion: () => Promise<void>, timeout?: number): Promise<void> {
    return eventually(this.page, assertion, timeout);
  }

  row(hash: string): Locator {
    return this.page.getByRole('row').filter({ hasText: hash });
  }

  async add(hash: string, description: string): Promise<void> {
    await this.page.getByRole('button', { name: 'Add hash' }).click();
    const dialog = this.page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: /^Hash/ }).fill(hash);
    await dialog.getByRole('textbox', { name: 'Description' }).fill(description);
    await dialog.getByRole('button', { name: 'Add hash' }).click();
    await expect(dialog).toBeHidden();
  }

  async remove(hash: string): Promise<void> {
    await this.page.getByRole('button', { name: `Remove ${hash}` }).click();
    await this.page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  }
}

async function eventually(
  page: Page,
  assertion: () => Promise<void>,
  timeout = 20_000,
): Promise<void> {
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click();
    await assertion();
  }).toPass({ timeout, intervals: [500, 1_000, 2_000] });
}

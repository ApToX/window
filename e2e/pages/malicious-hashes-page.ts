import { expect, type Locator, type Page } from '@playwright/test';
import { refreshUntilPasses } from '../helpers/eventually';
import { showRowsPerPage } from '../helpers/pagination';
import { MALICIOUS_HASHES_PAGE_SELECTORS as SELECTORS } from '../object-repository/selectors/malicious-hashes-page-selectors';

/** The Malicious hashes tab, with its add and remove dialogs. */
export class MaliciousHashesPage {
  readonly tab: Locator;
  readonly heading: Locator;
  readonly refreshButton: Locator;
  readonly addButton: Locator;
  /** The open dialog: the add form or the remove confirmation. */
  readonly dialog: Locator;
  readonly hashField: Locator;
  readonly descriptionField: Locator;
  readonly addDialogSubmitButton: Locator;
  readonly confirmRemoveButton: Locator;

  constructor(readonly page: Page) {
    this.tab = page.getByRole('tab', { name: SELECTORS.TAB });
    this.heading = page.getByRole('heading', { name: SELECTORS.HEADING });
    this.refreshButton = page.getByRole('button', { name: SELECTORS.REFRESH_BUTTON });
    this.addButton = page.getByRole('button', { name: SELECTORS.ADD_BUTTON });
    this.dialog = page.getByRole('dialog');
    this.hashField = this.dialog.getByRole('textbox', { name: SELECTORS.ADD_DIALOG_HASH_FIELD });
    this.descriptionField = this.dialog.getByRole('textbox', {
      name: SELECTORS.ADD_DIALOG_DESCRIPTION_FIELD,
    });
    this.addDialogSubmitButton = this.dialog.getByRole('button', {
      name: SELECTORS.ADD_DIALOG_SUBMIT_BUTTON,
    });
    this.confirmRemoveButton = this.dialog.getByRole('button', {
      name: SELECTORS.CONFIRM_REMOVE_BUTTON,
    });
  }

  /** Loads the app and opens this tab. */
  async goto(): Promise<void> {
    await this.page.goto('/');
    await this.tab.click();
    await this.isDisplayed();
  }

  async isDisplayed(): Promise<void> {
    await expect(this.heading).toBeVisible();
  }

  /** Clicks Refresh and re-checks `assertion` until it passes, so a test never waits for the polling interval. */
  eventually(assertion: () => Promise<void>, timeout?: number): Promise<void> {
    return refreshUntilPasses(this.refreshButton, assertion, timeout);
  }

  row(hash: string): Locator {
    return this.page.getByRole('row').filter({ hasText: hash });
  }

  async showRowsPerPage(rows: number): Promise<void> {
    await showRowsPerPage(this.page, rows);
  }

  /** Fills and submits the add form; the dialog stays open if the form refuses the hash. */
  async submitHash(hash: string, description = ''): Promise<void> {
    await this.addButton.click();
    await this.hashField.fill(hash);
    await this.descriptionField.fill(description);
    await this.addDialogSubmitButton.click();
  }

  /** Adds a hash and waits until the dialog closed, which means it was accepted. */
  async add(hash: string, description: string): Promise<void> {
    await this.submitHash(hash, description);
    await expect(this.dialog).toBeHidden();
  }

  async remove(hash: string): Promise<void> {
    await this.page.getByRole('button', { name: SELECTORS.REMOVE_BUTTON(hash) }).click();
    await this.confirmRemoveButton.click();
  }
}

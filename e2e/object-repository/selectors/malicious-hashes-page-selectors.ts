/** How the Malicious hashes page's elements are found: by accessible name, as a user would. */
export const MALICIOUS_HASHES_PAGE_SELECTORS = {
  TAB: 'Malicious hashes',
  HEADING: 'Malicious hashes',
  REFRESH_BUTTON: 'Refresh',
  ADD_BUTTON: 'Add hash',
  ADD_DIALOG_HASH_FIELD: /^Hash/,
  ADD_DIALOG_DESCRIPTION_FIELD: 'Description',
  ADD_DIALOG_SUBMIT_BUTTON: 'Add hash',
  CONFIRM_REMOVE_BUTTON: 'Remove',
  REMOVE_BUTTON: (hash: string): string => `Remove ${hash}`,
};

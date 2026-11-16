/**
 * How the Endpoints page's elements are found: accessible names (with their ARIA role in the page
 * object), so the tests find elements the way a user or a screen reader does.
 */
export const ENDPOINTS_PAGE_SELECTORS = {
  TAB: 'Endpoints',
  HEADING: 'Endpoints',
  TABLE: 'Endpoints',
  REFRESH_BUTTON: 'Refresh',
  /** Column positions in a row: UUID, state, last seen, next expected, ... */
  STATE_CELL_INDEX: 1,
  NEXT_EXPECTED_CELL_INDEX: 3,
  CONNECTED_ICON: 'Connected over TCP',
  THREATS_COLUMN_HEADER: 'Threats',
  THREATS_SORT_BUTTON: 'Threats',
  /** Any threat count button, whatever count it shows. */
  ANY_THREATS_BUTTON: /threat/,
  THREATS_DIALOG: /Detected threats/,
  THREATS_DIALOG_CLOSE_BUTTON: 'Close',
  THREATS_TABLE: 'Detected threats',
  SCAN_BUTTON: (endpointUuid: string): string => `Scan ${endpointUuid}`,
  /** The threat count button is named after the count it shows. */
  THREATS_BUTTON: (threatsCount: number): string => {
    if (threatsCount === 0) {
      return 'Show threats';
    }
    if (threatsCount === 1) {
      return 'Show 1 threat';
    }
    return `Show ${threatsCount} threats`;
  },
};

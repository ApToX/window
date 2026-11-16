/** The pagination bar under every paged table (MUI TablePagination), found by accessible name. */
export const PAGINATION_SELECTORS = {
  NEXT_PAGE_BUTTON: 'Go to next page',
  ROWS_PER_PAGE_OPTION: (rows: number): string => String(rows),
};

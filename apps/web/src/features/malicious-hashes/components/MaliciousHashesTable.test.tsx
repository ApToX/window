import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../../test/render';
import { MaliciousHashesTable } from './MaliciousHashesTable';

describe('MaliciousHashesTable', () => {
  it('does not call the list empty when only the page past its end is', () => {
    // An emptied last page, shown while the page before it loads.
    renderWithProviders(
      <MaliciousHashesTable
        data={{ items: [], total: 25, page: 2, pageSize: 25 }}
        query={{ page: 2, pageSize: 25 }}
        loading
        onPageChange={vi.fn()}
        onPageSizeChange={vi.fn()}
        onRemove={vi.fn()}
      />,
    );

    expect(screen.queryByText('The malicious list is empty.')).not.toBeInTheDocument();
  });
});

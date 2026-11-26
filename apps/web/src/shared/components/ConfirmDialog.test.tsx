import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../test/render';
import { ConfirmDialog } from './ConfirmDialog';

describe('ConfirmDialog', () => {
  it('stays open while its action runs', async () => {
    const onClose = vi.fn();
    const { user } = renderWithProviders(
      <ConfirmDialog
        open
        title="Remove?"
        confirmLabel="Remove"
        busy
        onConfirm={vi.fn()}
        onClose={onClose}
      >
        Sure?
      </ConfirmDialog>,
    );

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });
});

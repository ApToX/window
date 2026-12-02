import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../test/render';
import { LazyTooltip } from './LazyTooltip';

describe('LazyTooltip', () => {
  it('names its child and shows the title on hover, like Tooltip', async () => {
    const { user } = renderWithProviders(
      <LazyTooltip title="Copy UUID">
        <button type="button">copy</button>
      </LazyTooltip>,
    );

    const button = screen.getByRole('button', { name: 'Copy UUID' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    await user.hover(button);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copy UUID');
  });
});

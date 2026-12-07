import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { App } from '../../app/App';

describe('/dev/audio (somente DEV)', () => {
  it('renderiza os botões A/B por corda do baixo e do violão e as 3 variantes', async () => {
    render(
      <MemoryRouter initialEntries={['/dev/audio']}>
        <App />
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: /Laboratório de áudio do grave/ }),
    ).toBeInTheDocument();
    for (const note of ['E1', 'A1', 'D2', 'G2', 'E2', 'A2', 'D3']) {
      expect(screen.getByText(new RegExp(`^${note} \\(`))).toBeInTheDocument();
    }
    expect(screen.getAllByRole('button', { name: 'A atual' })).toHaveLength(7);
    expect(screen.getAllByRole('radio')).toHaveLength(3);
  });
});

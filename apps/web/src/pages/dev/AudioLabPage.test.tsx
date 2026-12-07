import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { App } from '../../app/App';

describe('/dev/audio (somente DEV)', () => {
  it('renderiza A, B, A depois B e B depois A por corda; baixo com 6 variantes e violão com 3', async () => {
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
    expect(screen.getAllByRole('button', { name: 'A depois B' })).toHaveLength(7);
    expect(screen.getAllByRole('button', { name: 'B depois A' })).toHaveLength(7);
    const bass = screen.getByRole('group', { name: 'Variante B do baixo' });
    const guitar = screen.getByRole('group', { name: 'Variante B do violão' });
    expect(bass.querySelectorAll('input[type="radio"]')).toHaveLength(6);
    expect(guitar.querySelectorAll('input[type="radio"]')).toHaveLength(3);
    expect(bass.textContent).toContain('Rodada 2: Redondo');
    expect(bass.textContent).toContain('Rodada 1: Natural');
    expect(guitar.textContent).not.toContain('Rodada 2');
  });
});

import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { getSyncRuntime } from './runtime';
import { SyncIndicator } from './SyncIndicator';
import type { SyncStatusState } from './syncEngine';

const show = (partial: Partial<SyncStatusState>) => {
  act(() => getSyncRuntime().engine.status.setState(partial));
  render(<SyncIndicator />);
};

describe('SyncIndicator', () => {
  it('convidado sem progresso: não aparece', () => {
    show({ mode: 'guest', guestLocal: 0 });
    expect(screen.queryByTestId('sync-indicator')).toBeNull();
  });

  it('convidado com progresso: "Salvo só neste aparelho"', () => {
    show({ mode: 'guest', guestLocal: 2 });
    expect(screen.getByRole('status')).toHaveTextContent('Salvo só neste aparelho');
  });

  it.each([
    [{ status: 'idle', pending: 0 }, 'Sincronizado'],
    [{ status: 'idle', pending: 1 }, '1 pendente'],
    [{ status: 'idle', pending: 3 }, '3 pendentes'],
    [{ status: 'syncing', pending: 3 }, 'Sincronizando…'],
    [{ status: 'offline', pending: 0 }, 'Sem conexão'],
    [{ status: 'offline', pending: 2 }, 'Sem conexão · 2 pendentes'],
    [{ status: 'error', pending: 2 }, 'Não deu para sincronizar agora. Vamos tentar de novo.'],
    [
      { status: 'session-expired', pending: 2 },
      'Sua sessão expirou. Entre de novo para sincronizar.',
    ],
  ] as const)('conta %j mostra "%s" (texto, não só cor)', (partial, text) => {
    show({ mode: 'account', ...partial });
    expect(screen.getByRole('status')).toHaveTextContent(text);
  });

  it('avisa quando há registros em quarentena', () => {
    show({ mode: 'account', status: 'idle', pending: 0, quarantined: 2 });
    expect(screen.getByText(/2 registros não puderam ser enviados/)).toBeInTheDocument();
  });
});

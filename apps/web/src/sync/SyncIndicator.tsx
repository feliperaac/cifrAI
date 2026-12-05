import { t, tp } from '../i18n';
import { useSyncStatus } from './useSyncStatus';

const pendingText = (n: number) =>
  n === 1 ? t('sync.pending.one') : tp('sync.pending.other', { n });

/**
 * Indicador discreto do estado do sync. Sempre ícone + texto (nunca só cor). Convidado: só mostra
 * quando já há progresso guardado, para não poluir a tela de quem ainda não fez nada.
 */
export function SyncIndicator() {
  const sync = useSyncStatus();
  const { mode, status, pending, guestLocal, quarantined } = sync;

  if (mode === 'guest' && guestLocal === 0) return null;

  let icon = '✓';
  let text: string;
  if (mode === 'guest') {
    icon = '●';
    text = t('sync.guest');
  } else if (status === 'session-expired') {
    icon = '!';
    text = t('sync.expired');
  } else if (status === 'offline') {
    icon = '○';
    text = pending > 0 ? `${t('sync.offline')} · ${pendingText(pending)}` : t('sync.offline');
  } else if (status === 'syncing') {
    icon = '↻';
    text = t('sync.syncing');
  } else if (status === 'error') {
    icon = '!';
    text = t('sync.error');
  } else if (pending > 0) {
    icon = '●';
    text = pendingText(pending);
  } else {
    text = t('sync.synced');
  }

  return (
    <div className="flex flex-col gap-1" data-testid="sync-indicator">
      <p role="status" className="m-0 text-sm text-muted">
        <span aria-hidden="true" className="mr-1 font-bold">
          {icon}
        </span>
        {text}
      </p>
      {quarantined > 0 && (
        <p className="m-0 text-sm text-muted">
          {quarantined === 1
            ? t('sync.quarantined.one')
            : tp('sync.quarantined.other', { n: quarantined })}
        </p>
      )}
    </div>
  );
}

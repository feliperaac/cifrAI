import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { t, tp, type MessageKey } from '../i18n';
import { useSyncStatus } from '../sync/useSyncStatus';
import { useAccount } from './accountStore';
import { logout } from './accountActions';
import { ClaimPrompt } from './ClaimPrompt';

type LogoutState =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'pending'; pending: number }
  | { kind: 'error'; key: MessageKey };

/** Bloco de conta do Perfil: convidado, conectado (com logout seguro) ou sessão expirada. */
export function AccountCard() {
  const { phase, user } = useAccount();
  const { mode, guestLocal } = useSyncStatus();
  const [state, setState] = useState<LogoutState>({ kind: 'idle' });
  const [claimDone, setClaimDone] = useState(false);

  if (phase === 'unknown') return null;

  const run = async (discardPending: boolean) => {
    setState({ kind: 'working' });
    try {
      const outcome = await logout({ discardPending });
      if (outcome.kind === 'pending') setState({ kind: 'pending', pending: outcome.pending });
      else if (outcome.kind === 'offline')
        setState({ kind: 'error', key: 'account.logout.offline' });
      else setState({ kind: 'idle' });
    } catch {
      setState({ kind: 'error', key: 'account.logout.error' });
    }
  };

  if (mode === 'guest') {
    return (
      <section aria-labelledby="account-title" className="card flex flex-col gap-3">
        <h2 id="account-title" className="m-0 font-display text-xl font-extrabold">
          {t('account.title')}
        </h2>
        <p className="m-0 text-muted">{t('account.guestHint')}</p>
        <Link to="/cadastro" className="btn" data-variant="primary" data-full="true">
          {t('account.registerLink')}
        </Link>
        <Link to="/entrar" className="btn" data-variant="secondary" data-full="true">
          {t('account.signInLink')}
        </Link>
      </section>
    );
  }

  if (mode === 'expired') {
    return (
      <section aria-labelledby="account-title" className="card flex flex-col gap-3">
        <h2 id="account-title" className="m-0 font-display text-xl font-extrabold">
          {t('account.title')}
        </h2>
        <p role="status" className="m-0 text-muted">
          {t('account.expiredHint')}
        </p>
        <Link to="/entrar" className="btn" data-variant="primary" data-full="true">
          {t('account.signInLink')}
        </Link>
      </section>
    );
  }

  const name = user?.displayName ?? user?.email;
  return (
    <section aria-labelledby="account-title" className="card flex flex-col gap-3">
      <h2 id="account-title" className="m-0 font-display text-xl font-extrabold">
        {t('account.title')}
      </h2>
      {/* Texto puro: displayName vem do usuário e nunca vira HTML. */}
      <p className="m-0 text-muted">
        {name === undefined ? t('account.signedIn') : tp('account.signedInAs', { name })}
      </p>
      {guestLocal > 0 && !claimDone && <ClaimPrompt onFinish={() => setClaimDone(true)} />}
      {state.kind === 'pending' ? (
        <div role="alertdialog" aria-labelledby="logout-pending" className="flex flex-col gap-3">
          <h3 id="logout-pending" className="m-0 font-display text-lg font-extrabold">
            {t('account.logout.pending.title')}
          </h3>
          <p className="m-0">{tp('account.logout.pending.body', { n: state.pending })}</p>
          <Button fullWidth onClick={() => void run(false)}>
            {t('account.logout.pending.retry')}
          </Button>
          <Button variant="secondary" fullWidth onClick={() => void run(true)}>
            {t('account.logout.pending.discard')}
          </Button>
          <Button variant="ghost" fullWidth onClick={() => setState({ kind: 'idle' })}>
            {t('account.logout.pending.cancel')}
          </Button>
        </div>
      ) : (
        <Button
          variant="secondary"
          fullWidth
          loading={state.kind === 'working'}
          onClick={() => void run(false)}
        >
          {t('account.logout')}
        </Button>
      )}
      {state.kind === 'error' && (
        <p role="alert" className="field__error">
          <span aria-hidden="true">! </span>
          {t(state.key)}
        </p>
      )}
    </section>
  );
}

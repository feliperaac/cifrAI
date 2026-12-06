import type { AuthUser } from '@cifrai/shared';
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { t, tp, type MessageKey } from '../i18n';
import { cancelSignIn, completeAuth, discardOtherAccountAndEnter } from './accountActions';
import type { AuthOutcome } from './accountActions';
import { ClaimPrompt } from './ClaimPrompt';

type Stage =
  { kind: 'form' } | { kind: 'other-pending'; user: AuthUser; pending: number } | { kind: 'claim' };

interface Options {
  /** Chamado quando a pessoa desiste no aviso de "outra conta" (a sessão do servidor já foi encerrada). */
  onCancel?: () => void;
}

/**
 * Caminho único de sucesso (senha, cadastro e Google): liga a sessão local e conduz o convidado pelas
 * etapas "outra conta pendente" e "levar progresso". `view` é `null` enquanto o formulário manda.
 */
export function useAuthCompletion({ onCancel }: Options = {}): {
  view: ReactNode;
  enter: (user: AuthUser) => Promise<void>;
} {
  const navigate = useNavigate();
  const [stage, setStage] = useState<Stage>({ kind: 'form' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);

  const goHome = () => navigate('/', { replace: true });
  const handle = (user: AuthUser, outcome: AuthOutcome): boolean => {
    if (outcome.kind === 'other-account-pending') {
      setStage({ kind: 'other-pending', user, pending: outcome.pending });
      return false;
    }
    if (outcome.guestPending > 0) setStage({ kind: 'claim' });
    else goHome();
    return true;
  };

  const enter = async (user: AuthUser) => {
    handle(user, await completeAuth(user));
  };

  let view: ReactNode = null;
  if (stage.kind === 'claim') {
    view = (
      <div className="flex flex-col gap-4 py-4">
        <ClaimPrompt onFinish={goHome} />
      </div>
    );
  } else if (stage.kind === 'other-pending') {
    const { user, pending } = stage;
    view = (
      <section aria-labelledby="page-title" className="flex flex-col gap-3 py-4">
        <h1 id="page-title" className="font-display text-2xl font-extrabold">
          {t('account.otherPending.title')}
        </h1>
        <p role="alert" className="m-0">
          {tp('account.otherPending.body', { n: pending })}
        </p>
        <Button
          fullWidth
          loading={busy}
          onClick={() => {
            setBusy(true);
            void discardOtherAccountAndEnter(user)
              .then((outcome) => {
                if (!handle(user, outcome)) setError('account.error.generic');
              })
              .catch(() => setError('account.error.generic'))
              .finally(() => setBusy(false));
          }}
        >
          {t('account.otherPending.discard')}
        </Button>
        <Button
          variant="secondary"
          fullWidth
          onClick={() => {
            void cancelSignIn().then(() => {
              setStage({ kind: 'form' });
              onCancel?.();
            });
          }}
        >
          {t('account.otherPending.cancel')}
        </Button>
        {error !== null && (
          <p role="alert" className="field__error">
            {t(error)}
          </p>
        )}
      </section>
    );
  }
  return { view, enter };
}

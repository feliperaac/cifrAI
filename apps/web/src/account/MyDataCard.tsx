import { useState } from 'react';
import { Button } from '../components/ui/Button';
import { t, type MessageKey } from '../i18n';
import { useSyncStatus } from '../sync/useSyncStatus';
import { dataErrorKey, downloadMyData } from './dataActions';

type State =
  { kind: 'idle' } | { kind: 'working' } | { kind: 'done' } | { kind: 'error'; key: MessageKey };

/** "Meus dados" (LGPD art. 18, V): baixa o JSON do titular. Só com conta conectada. */
export function MyDataCard() {
  const { mode } = useSyncStatus();
  const [state, setState] = useState<State>({ kind: 'idle' });
  if (mode !== 'account') return null;

  const run = async () => {
    if (state.kind === 'working') return;
    setState({ kind: 'working' });
    try {
      await downloadMyData();
      setState({ kind: 'done' });
    } catch (err) {
      setState({ kind: 'error', key: dataErrorKey(err, 'export') });
    }
  };

  return (
    <section aria-labelledby="mydata-title" className="card flex flex-col gap-3">
      <h2 id="mydata-title" className="m-0 font-display text-xl font-extrabold">
        {t('data.title')}
      </h2>
      <p className="m-0 text-muted">{t('data.privacy')}</p>
      <Button
        variant="secondary"
        fullWidth
        loading={state.kind === 'working'}
        onClick={() => void run()}
      >
        {state.kind === 'working' ? t('data.download.working') : t('data.download')}
      </Button>
      {state.kind === 'done' && (
        <p role="status" className="m-0 font-semibold">
          <span aria-hidden="true">✓ </span>
          {t('data.download.done')}
        </p>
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

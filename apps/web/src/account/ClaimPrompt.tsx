import { useState } from 'react';
import { t } from '../i18n';
import { Button } from '../components/ui/Button';
import { claimGuestProgress, discardGuest } from './accountActions';

type Step = 'ask' | 'working' | 'incomplete' | 'done' | 'discarded' | 'failed';

/** "Levar o progresso deste aparelho para a conta?" (ADR-0002 item 7). `onFinish` fecha o fluxo. */
export function ClaimPrompt({ onFinish }: { onFinish: () => void }) {
  const [step, setStep] = useState<Step>('ask');

  const take = async () => {
    setStep('working');
    try {
      const { remaining } = await claimGuestProgress();
      setStep(remaining === 0 ? 'done' : 'incomplete');
    } catch {
      setStep('failed');
    }
  };
  const discard = async () => {
    try {
      await discardGuest();
      setStep('discarded');
    } catch {
      setStep('failed');
    }
  };

  if (step === 'done' || step === 'discarded') {
    return (
      <section aria-labelledby="claim-title" className="flex flex-col gap-3">
        <h2 id="claim-title" className="font-display text-xl font-extrabold">
          {t('claim.title')}
        </h2>
        <p role="status" className="m-0">
          <span aria-hidden="true">✓ </span>
          {step === 'done' ? t('claim.done') : t('claim.discarded')}
        </p>
        <Button fullWidth onClick={onFinish}>
          {t('claim.continue')}
        </Button>
      </section>
    );
  }

  const retry = step === 'incomplete' || step === 'failed';
  return (
    <section aria-labelledby="claim-title" className="flex flex-col gap-3">
      <h2 id="claim-title" className="font-display text-xl font-extrabold">
        {t('claim.title')}
      </h2>
      <p className="m-0 text-muted">{t('claim.body')}</p>
      {step === 'working' && (
        <p role="status" className="m-0">
          {t('claim.working')}
        </p>
      )}
      {retry && (
        <p role="alert" className="m-0 font-bold text-danger">
          <span aria-hidden="true">! </span>
          {step === 'failed' ? t('account.error.generic') : t('claim.incomplete')}
        </p>
      )}
      <Button fullWidth loading={step === 'working'} onClick={() => void take()}>
        {retry ? t('claim.retry') : t('claim.take')}
      </Button>
      <Button
        variant="secondary"
        fullWidth
        disabled={step === 'working'}
        onClick={() => void discard()}
      >
        {t('claim.discard')}
      </Button>
    </section>
  );
}

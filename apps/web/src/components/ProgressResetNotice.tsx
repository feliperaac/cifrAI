import { t } from '../i18n';
import { dismissProgressResetNotice, useProgressResetNotice } from '../sync/progressNotice';
import { Button } from './ui/Button';

export function ProgressResetNotice() {
  const visible = useProgressResetNotice();
  if (!visible) return null;
  return (
    <div role="status" className="card mx-4 mt-2 flex flex-col gap-3">
      <p className="m-0 font-bold">{t('progressReset.notice')}</p>
      <Button variant="secondary" onClick={dismissProgressResetNotice}>
        {t('progressReset.dismiss')}
      </Button>
    </div>
  );
}

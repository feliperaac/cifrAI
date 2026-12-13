import { ADMIN_REASON_MAX, ADMIN_REASON_MIN, type AdminUserStatus } from '@cifrai/shared';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { TextField } from '../account/TextField';
import { Button } from '../components/ui/Button';
import type { ActionSpec } from './actions';
import { AdminApiError, AdminNetworkError } from './adminApi';
import { getAdminSession, useAdminState } from './adminSession';
import { timeOf } from './format';
import { ta, type AdminMessageKey } from './messages';

export interface ActionDialogProps {
  action: ActionSpec;
  userId: string;
  /** Só para `undoReset`. */
  resetId?: number;
  userStatus?: AdminUserStatus;
  onClose: () => void;
  /** Depois de sucesso e do fechamento: a tela recarrega os dados. */
  onDone: () => void;
}

function uuid(): string {
  return globalThis.crypto.randomUUID();
}

const CONFLICT_CODES = new Set([
  'ALREADY_DISABLED',
  'NOT_DISABLED',
  'PENDING_DELETION',
  'ALREADY_SCHEDULED',
  'NOT_SCHEDULED',
  'ALREADY_UNDONE',
]);

function failureKey(err: unknown): AdminMessageKey {
  if (err instanceof AdminNetworkError) return 'admin.error.offline';
  if (err instanceof AdminApiError) {
    switch (err.code) {
      case 'INVALID_CODE':
        return 'admin.dialog.error.invalidCode';
      case 'REASON_INVALID':
        return 'admin.dialog.error.reason';
      case 'NOT_FOUND':
        return 'admin.dialog.error.notFound';
      case 'IDEMPOTENCY_KEY_REUSED':
        return 'admin.dialog.error.keyReused';
      case 'RESET_PURGED':
      case 'UNDO_WINDOW_EXPIRED':
        return 'admin.dialog.error.window';
      case 'RATE_LIMITED':
        return 'admin.error.rateNoWait';
      case 'FORBIDDEN':
        return 'admin.dialog.error.forbidden';
      default:
        if (CONFLICT_CODES.has(err.code)) return 'admin.dialog.error.conflict';
    }
  }
  return 'admin.error.generic';
}

/**
 * Confirmação de ação destrutiva: motivo (10 a 500), checkbox explícito e step-up TOTP (janela de 5 min).
 * A `Idempotency-Key` nasce por tentativa e é REUTILIZADA no retry com o mesmo texto; mudar o motivo gera
 * outra (o servidor devolve 409 se a mesma chave chegar com corpo diferente).
 */
export function ActionDialog({ action, userId, resetId, onClose, onDone }: ActionDialogProps) {
  const uid = useId();
  const stepUpUntil = useAdminState((s) => s.stepUpUntil);
  const [now, setNow] = useState(() => Date.now());
  const [reason, setReason] = useState('');
  const [code, setCode] = useState('');
  const [agree, setAgree] = useState(false);
  const [agreeNow, setAgreeNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminMessageKey | null>(null);
  const [done, setDone] = useState(false);
  const attempt = useRef<{ key: string; fingerprint: string } | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    reasonRef.current?.focus();
    return () => opener?.focus?.();
  }, []);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  const stepUpActive = stepUpUntil !== null && stepUpUntil > now;
  const trimmed = reason.trim();
  const reasonOk = trimmed.length >= ADMIN_REASON_MIN && trimmed.length <= ADMIN_REASON_MAX;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!reasonOk) return setError('admin.dialog.error.reason');
    if (!agree || (action.irreversible === true && !agreeNow)) {
      return setError('admin.dialog.error.confirm');
    }
    if (!stepUpActive && !/^\d{6}$/.test(code.trim())) return setError('admin.dialog.error.code');

    setBusy(true);
    setError(null);
    const session = getAdminSession();
    try {
      if (!stepUpActive) {
        await session.stepUp(code.trim());
        setCode('');
      }
      const body = {
        reason: trimmed,
        ...(action.immediate === undefined ? {} : { immediate: action.immediate }),
      };
      const fingerprint = JSON.stringify([action.id, userId, resetId, body]);
      if (attempt.current?.fingerprint !== fingerprint) {
        attempt.current = { key: uuid(), fingerprint };
      }
      await session.api.action(action.path(userId, resetId), body, attempt.current.key);
      setDone(true);
    } catch (err) {
      if (err instanceof AdminApiError && err.code === 'STEP_UP_REQUIRED') session.clearStepUp();
      setError(failureKey(err));
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!busy) onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    // Foco preso no modal.
    const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    if (!focusable || focusable.length === 0) return;
    const first = focusable[0] as HTMLElement;
    const last = focusable[focusable.length - 1] as HTMLElement;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const title = ta('admin.dialog.confirmTitle', { action: ta(action.label) });

  return (
    <div className="adm-overlay" onKeyDown={onKeyDown}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        aria-describedby={`${uid}-warn`}
        className="adm-dialog"
      >
        <h2 id={`${uid}-title`} className="adm-h2">
          {title}
        </h2>
        <p id={`${uid}-warn`} className="adm-warn" data-danger={action.danger}>
          <span aria-hidden="true">{action.danger ? '▲ ' : 'i '}</span>
          {ta(action.warn)}
        </p>
        {done ? (
          <>
            <p role="status" className="m-0 font-bold">
              <span aria-hidden="true">✓ </span>
              {ta('admin.dialog.done')}
            </p>
            <Button
              fullWidth
              onClick={() => {
                onClose();
                onDone();
              }}
            >
              {ta('admin.dialog.close')}
            </Button>
          </>
        ) : (
          <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
            <div className="field">
              <label htmlFor={`${uid}-reason`} className="field__label">
                {ta('admin.dialog.reason')}
              </label>
              <textarea
                id={`${uid}-reason`}
                ref={reasonRef}
                className="field__input adm-textarea"
                rows={3}
                maxLength={ADMIN_REASON_MAX}
                value={reason}
                aria-describedby={`${uid}-hint ${uid}-count`}
                onChange={(e) => setReason(e.target.value)}
              />
              <p id={`${uid}-hint`} className="field__hint">
                {ta('admin.dialog.reasonHint')}
              </p>
              <p id={`${uid}-count`} className="field__hint">
                {ta('admin.dialog.reasonCount', { n: trimmed.length })}
              </p>
            </div>
            {stepUpActive ? (
              <p className="m-0 text-muted">
                {ta('admin.dialog.stepUpActive', { time: timeOf(stepUpUntil) })}
              </p>
            ) : (
              <TextField
                label={ta('admin.dialog.code')}
                hint={ta('admin.dialog.codeHint')}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              />
            )}
            <label className="adm-check">
              <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
              <span>{ta('admin.dialog.confirmCheck')}</span>
            </label>
            {action.irreversible === true && (
              <label className="adm-check">
                <input
                  type="checkbox"
                  checked={agreeNow}
                  onChange={(e) => setAgreeNow(e.target.checked)}
                />
                <span>{ta('admin.dialog.confirmNow')}</span>
              </label>
            )}
            {error !== null && (
              <p role="alert" className="field__error">
                <span aria-hidden="true">! </span>
                {ta(error)}
                {error === 'admin.error.offline' && ` ${ta('admin.dialog.retryNote')}`}
              </p>
            )}
            <Button type="submit" fullWidth loading={busy}>
              {ta('admin.dialog.submit')}
            </Button>
            <Button variant="ghost" fullWidth disabled={busy} onClick={onClose}>
              {ta('admin.dialog.cancel')}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}

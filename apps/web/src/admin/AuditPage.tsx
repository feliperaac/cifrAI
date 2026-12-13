import { AdminAuditQuerySchema } from '@cifrai/shared';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { getAdminSession } from './adminSession';
import { dt } from './format';
import { ta } from './messages';
import { PagedBoundary } from './PagedBoundary';
import { usePagedList } from './usePagedList';

interface Filters {
  action: string;
  result: '' | 'ok' | 'denied' | 'error';
  target: string;
}
const EMPTY: Filters = { action: '', result: '', target: '' };
const RESULT_ICON = { ok: '✓', denied: '✕', error: '!' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function AuditPage() {
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [formError, setFormError] = useState<string | null>(null);

  const list = usePagedList(
    (cursor) =>
      getAdminSession().api.audit({
        ...(applied.action === '' ? {} : { action: applied.action }),
        ...(applied.result === '' ? {} : { result: applied.result }),
        ...(applied.target === '' ? {} : { target: applied.target }),
        ...(cursor === undefined ? {} : { cursor }),
      }),
    JSON.stringify(applied),
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next: Filters = { ...draft, action: draft.action.trim(), target: draft.target.trim() };
    if (next.target !== '' && !UUID.test(next.target)) {
      setFormError(ta('admin.audit.targetInvalid'));
      return;
    }
    if (next.action !== '' && !AdminAuditQuerySchema.shape.action.safeParse(next.action).success) {
      setFormError(ta('admin.error.generic'));
      return;
    }
    setFormError(null);
    setApplied(next);
  };

  return (
    <section aria-labelledby="adm-audit-title" className="adm-section">
      <h1 id="adm-audit-title" className="adm-h1">
        {ta('admin.audit.title')}
      </h1>
      <form onSubmit={submit} className="adm-filters" noValidate>
        <label className="adm-field adm-field--grow">
          <span>{ta('admin.audit.action')}</span>
          <input
            className="field__input"
            value={draft.action}
            maxLength={64}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setDraft({ ...draft, action: e.target.value })}
          />
        </label>
        <label className="adm-field">
          <span>{ta('admin.audit.result')}</span>
          <select
            className="field__input"
            value={draft.result}
            onChange={(e) => setDraft({ ...draft, result: e.target.value as Filters['result'] })}
          >
            <option value="">{ta('admin.users.all')}</option>
            <option value="ok">{ta('admin.result.ok')}</option>
            <option value="denied">{ta('admin.result.denied')}</option>
            <option value="error">{ta('admin.result.error')}</option>
          </select>
        </label>
        <label className="adm-field adm-field--grow">
          <span>{ta('admin.audit.target')}</span>
          <input
            className="field__input"
            value={draft.target}
            maxLength={36}
            spellCheck={false}
            aria-invalid={formError !== null || undefined}
            onChange={(e) => setDraft({ ...draft, target: e.target.value })}
          />
        </label>
        <button type="submit" className="btn" data-variant="primary">
          {ta('admin.audit.apply')}
        </button>
        <button
          type="button"
          className="btn"
          data-variant="ghost"
          onClick={() => {
            setDraft(EMPTY);
            setApplied(EMPTY);
            setFormError(null);
          }}
        >
          {ta('admin.audit.clear')}
        </button>
      </form>
      {formError !== null && (
        <p role="alert" className="field__error">
          <span aria-hidden="true">! </span>
          {formError}
        </p>
      )}
      <PagedBoundary list={list} emptyMessage={ta('admin.audit.empty')}>
        {(items) => (
          <ul aria-label={ta('admin.audit.list')} className="adm-logs">
            {items.map((a) => (
              <li key={a.chainSeq} className="adm-log">
                <span className="adm-log__title">
                  <span className="adm-result" data-result={a.result}>
                    <span aria-hidden="true">{RESULT_ICON[a.result]} </span>
                    {ta(`admin.result.${a.result}`)}
                  </span>{' '}
                  {a.action}
                </span>
                <span className="adm-log__sub">
                  #{a.chainSeq} · {dt(a.occurredAt)}
                  {a.adminEmail !== null && ` · ${ta('admin.audit.by', { who: a.adminEmail })}`}
                </span>
                {a.targetUserId !== null && (
                  <Link to={`/usuarios/${a.targetUserId}`} className="adm-log__meta">
                    {a.targetUserId}
                  </Link>
                )}
                {(a.reason !== null || a.code !== null) && (
                  <span className="adm-log__meta">
                    {[a.code, a.reason].filter((v): v is string => v !== null).join(' · ')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </PagedBoundary>
    </section>
  );
}

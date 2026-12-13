import type { AdminUserStatus } from '@cifrai/shared';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { getAdminSession } from './adminSession';
import { dt, num } from './format';
import { ta } from './messages';
import { PagedBoundary } from './PagedBoundary';
import { StatusBadge } from './StatusBadge';
import { usePagedList } from './usePagedList';

interface Filters {
  q: string;
  status: AdminUserStatus | '';
  provider: 'password' | 'google' | '';
}

export function UsersPage() {
  const [draft, setDraft] = useState<Filters>({ q: '', status: '', provider: '' });
  const [applied, setApplied] = useState<Filters>(draft);

  const list = usePagedList(
    (cursor) =>
      getAdminSession().api.users({
        ...(applied.q === '' ? {} : { q: applied.q }),
        ...(applied.status === '' ? {} : { status: applied.status }),
        ...(applied.provider === '' ? {} : { provider: applied.provider }),
        ...(cursor === undefined ? {} : { cursor }),
      }),
    JSON.stringify(applied),
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setApplied({ ...draft, q: draft.q.trim() });
  };

  return (
    <section aria-labelledby="adm-users-title" className="adm-section">
      <h1 id="adm-users-title" className="adm-h1">
        {ta('admin.users.title')}
      </h1>
      <form role="search" onSubmit={submit} className="adm-filters">
        <label className="adm-field adm-field--grow">
          <span>{ta('admin.users.search')}</span>
          <input
            type="search"
            className="field__input"
            value={draft.q}
            maxLength={100}
            onChange={(e) => setDraft({ ...draft, q: e.target.value })}
          />
        </label>
        <label className="adm-field">
          <span>{ta('admin.users.status')}</span>
          <select
            className="field__input"
            value={draft.status}
            onChange={(e) => setDraft({ ...draft, status: e.target.value as Filters['status'] })}
          >
            <option value="">{ta('admin.users.all')}</option>
            <option value="active">{ta('admin.status.active')}</option>
            <option value="disabled">{ta('admin.status.disabled')}</option>
            <option value="pending_deletion">{ta('admin.status.pending_deletion')}</option>
          </select>
        </label>
        <label className="adm-field">
          <span>{ta('admin.users.provider')}</span>
          <select
            className="field__input"
            value={draft.provider}
            onChange={(e) =>
              setDraft({ ...draft, provider: e.target.value as Filters['provider'] })
            }
          >
            <option value="">{ta('admin.users.all')}</option>
            <option value="password">{ta('admin.provider.password')}</option>
            <option value="google">{ta('admin.provider.google')}</option>
          </select>
        </label>
        <button type="submit" className="btn" data-variant="primary">
          {ta('admin.users.searchSubmit')}
        </button>
      </form>
      <PagedBoundary list={list} emptyMessage={ta('admin.users.empty')}>
        {(items) => (
          <ul aria-label={ta('admin.users.list')} className="adm-list">
            {items.map((u) => (
              <li key={u.id}>
                <Link to={`/usuarios/${u.id}`} className="adm-row">
                  <span className="adm-row__main">
                    <span className="adm-row__title">{u.emailMasked}</span>
                    <span className="adm-row__sub">
                      {ta('admin.users.created', { date: dt(u.createdAt) })}
                    </span>
                  </span>
                  <span className="adm-row__meta">
                    <StatusBadge status={u.status} />
                    <span className="adm-num">{ta('admin.users.xp', { n: num(u.xpTotal) })}</span>
                    <span className="adm-num">
                      {ta('admin.users.streak', { n: num(u.streakCurrent) })}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </PagedBoundary>
    </section>
  );
}

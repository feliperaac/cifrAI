import { useId } from 'react';
import { getAdminSession } from './adminSession';
import type { UserLogItem, UserLogKind } from './adminApi';
import { dt } from './format';
import { ta, type AdminMessageKey } from './messages';
import { PagedBoundary } from './PagedBoundary';
import { usePagedList } from './usePagedList';

const TABS: { kind: UserLogKind; label: AdminMessageKey }[] = [
  { kind: 'auth-events', label: 'admin.logs.authEvents' },
  { kind: 'sync-batches', label: 'admin.logs.syncBatches' },
  { kind: 'sessions', label: 'admin.logs.sessions' },
  { kind: 'progress-resets', label: 'admin.logs.progressResets' },
];

const dash = (v: string | null) => v ?? ta('admin.none');

function Row({ title, sub, meta }: { title: string; sub?: string; meta?: string }) {
  return (
    <li className="adm-log">
      <span className="adm-log__title">{title}</span>
      {sub !== undefined && <span className="adm-log__sub">{sub}</span>}
      {meta !== undefined && <span className="adm-log__meta">{meta}</span>}
    </li>
  );
}

function renderItem(
  kind: UserLogKind,
  item: unknown,
  canAct: boolean,
  onUndo: (resetId: number) => void,
) {
  switch (kind) {
    case 'auth-events': {
      const e = item as UserLogItem<'auth-events'>;
      return (
        <Row
          key={e.id}
          title={e.eventType}
          sub={`${dt(e.occurredAt)} · ${ta('admin.logs.col.ip')} ${dash(e.ip)}`}
          meta={[e.reason, e.clientKind].filter((v): v is string => v !== null).join(' · ')}
        />
      );
    }
    case 'sync-batches': {
      const b = item as UserLogItem<'sync-batches'>;
      return (
        <Row
          key={b.id}
          title={`${b.accepted} / ${b.duplicate} / ${b.rejected}`}
          sub={`${dt(b.receivedAt)} · ${ta('admin.logs.col.epoch')} ${b.progressEpoch ?? '-'}`}
          meta={`${ta('admin.logs.col.device')} ${b.deviceId.slice(0, 8)}`}
        />
      );
    }
    case 'sessions': {
      const s = item as UserLogItem<'sessions'>;
      return (
        <Row
          key={s.id}
          title={
            s.revokedAt === null
              ? `● ${ta('admin.logs.session.active')}`
              : `■ ${ta('admin.logs.session.revoked', { date: dt(s.revokedAt) })}`
          }
          sub={`${dt(s.createdAt)} · ${dash(s.clientKind)}`}
          meta={ta('admin.logs.session.lastSeen', { date: dt(s.lastSeenAt) })}
        />
      );
    }
    case 'progress-resets': {
      const r = item as UserLogItem<'progress-resets'>;
      const undoable = r.undoneAt === null && r.purgedAt === null;
      return (
        <li key={r.id} className="adm-log">
          <span className="adm-log__title">
            {r.source} · {r.eventCount} {ta('admin.logs.col.events').toLowerCase()}
          </span>
          <span className="adm-log__sub">
            {dt(r.resetAt)} · {ta('admin.logs.col.xpBefore')} {r.xpBefore}
          </span>
          <span className="adm-log__meta">
            {r.undoneAt !== null
              ? ta('admin.logs.reset.undone', { date: dt(r.undoneAt) })
              : r.purgedAt !== null
                ? ta('admin.logs.reset.purged')
                : ta('admin.logs.reset.open')}
          </span>
          {undoable && (
            <button
              type="button"
              className="btn"
              data-variant="secondary"
              aria-disabled={!canAct || undefined}
              onClick={() => {
                if (canAct) onUndo(r.id);
              }}
            >
              {ta('admin.actions.undoReset')}
            </button>
          )}
        </li>
      );
    }
  }
}

interface UserLogsProps {
  userId: string;
  kind: UserLogKind;
  onKind: (kind: UserLogKind) => void;
  /** Muda depois de uma ação: recarrega o registro aberto. */
  version: number;
  canAct: boolean;
  onUndo: (resetId: number) => void;
}

export function UserLogs({ userId, kind, onKind, version, canAct, onUndo }: UserLogsProps) {
  const uid = useId();
  const list = usePagedList<unknown>(
    (cursor) => getAdminSession().api.userLog(userId, kind, cursor),
    `${userId}|${kind}|${version}`,
  );
  return (
    <div className="adm-block">
      <h2 className="adm-h2">{ta('admin.logs.label')}</h2>
      <div role="group" aria-label={ta('admin.logs.label')} className="adm-tabs">
        {TABS.map((tab) => (
          <button
            key={tab.kind}
            type="button"
            id={`${uid}-${tab.kind}`}
            className="adm-tab"
            aria-pressed={kind === tab.kind}
            onClick={() => onKind(tab.kind)}
          >
            {ta(tab.label)}
          </button>
        ))}
      </div>
      <PagedBoundary list={list} emptyMessage={ta('admin.logs.empty')}>
        {(items) => (
          <ul className="adm-logs">{items.map((i) => renderItem(kind, i, canAct, onUndo))}</ul>
        )}
      </PagedBoundary>
    </div>
  );
}

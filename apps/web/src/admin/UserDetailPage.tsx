import type { AdminUserDetail } from '@cifrai/shared';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ActionDialog } from './ActionDialog';
import { ACTIONS, actionsFor, type ActionId } from './actions';
import { getAdminSession, useAdminState } from './adminSession';
import type { UserLogKind } from './adminApi';
import { dt, num } from './format';
import { ta } from './messages';
import { QueryBoundary } from './QueryBoundary';
import { StatusBadge } from './StatusBadge';
import { UserLogs } from './UserLogs';
import { useAdminQuery } from './useAdminQuery';

interface OpenAction {
  id: ActionId;
  resetId?: number;
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="adm-fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Facts({ u }: { u: AdminUserDetail }) {
  const logins = [
    u.hasPassword ? ta('admin.provider.password') : null,
    u.hasGoogle ? ta('admin.provider.google') : null,
  ]
    .filter((v): v is string => v !== null)
    .join(', ');
  return (
    <dl className="adm-facts">
      <Fact label={ta('admin.detail.email')} value={u.email} />
      <Fact label={ta('admin.detail.name')} value={u.displayName ?? ta('admin.none')} />
      <Fact label={ta('admin.detail.logins')} value={logins === '' ? ta('admin.none') : logins} />
      <Fact label={ta('admin.detail.ageBand')} value={u.ageBand ?? ta('admin.none')} />
      <Fact label={ta('admin.detail.guardian')} value={dt(u.guardianConsentAt)} />
      <Fact label={ta('admin.detail.timezone')} value={u.timezone} />
      <Fact label={ta('admin.detail.created')} value={dt(u.createdAt)} />
      {u.disabledAt !== null && (
        <Fact label={ta('admin.detail.disabledAt')} value={dt(u.disabledAt)} />
      )}
      {u.deletionScheduledFor !== null && (
        <Fact label={ta('admin.detail.deletion')} value={dt(u.deletionScheduledFor)} />
      )}
      <Fact label={ta('admin.detail.xp')} value={num(u.xpTotal)} />
      <Fact
        label={ta('admin.detail.streak')}
        value={`${num(u.streakCurrent)} / ${num(u.streakBest)}`}
      />
      <Fact label={ta('admin.detail.epoch')} value={num(u.progressEpoch)} />
      <Fact
        label={ta('admin.detail.lastActivity')}
        value={u.lastActivityDate ?? ta('admin.none')}
      />
    </dl>
  );
}

export function UserDetailPage() {
  const { id = '' } = useParams();
  const role = useAdminState((s) => s.admin?.role);
  const canAct = role === 'owner';
  const [open, setOpen] = useState<OpenAction | null>(null);
  const [logKind, setLogKind] = useState<UserLogKind>('auth-events');
  const [logsVersion, setLogsVersion] = useState(0);
  const { state, reload } = useAdminQuery(() => getAdminSession().api.user(id), id);

  const refresh = () => {
    reload();
    setLogsVersion((n) => n + 1);
  };

  return (
    <section aria-labelledby="adm-detail-title" className="adm-section">
      <Link to="/usuarios" className="adm-back">
        <span aria-hidden="true">← </span>
        {ta('admin.back')}
      </Link>
      <h1 id="adm-detail-title" className="adm-h1">
        {ta('admin.detail.title')}
      </h1>
      <QueryBoundary state={state} onRetry={reload}>
        {(u) => (
          <>
            <p className="m-0">
              <StatusBadge status={u.status} />
            </p>
            <Facts u={u} />
            <p className="adm-muted">{ta('admin.detail.readNote')}</p>

            <div className="adm-block">
              <h2 className="adm-h2">{ta('admin.actions.title')}</h2>
              {!canAct && <p className="adm-note">{ta('admin.actions.viewerNote')}</p>}
              <div className="adm-actions">
                {actionsFor(u).map((aid) => (
                  <button
                    key={aid}
                    type="button"
                    className="btn"
                    data-variant={ACTIONS[aid].danger ? 'secondary' : 'primary'}
                    aria-disabled={!canAct || undefined}
                    onClick={() => {
                      if (canAct) setOpen({ id: aid });
                    }}
                  >
                    {ta(ACTIONS[aid].label)}
                  </button>
                ))}
              </div>
            </div>

            <UserLogs
              userId={u.id}
              kind={logKind}
              onKind={setLogKind}
              version={logsVersion}
              canAct={canAct}
              onUndo={(resetId) => setOpen({ id: 'undoReset', resetId })}
            />
            {open !== null && (
              <ActionDialog
                action={ACTIONS[open.id]}
                userId={u.id}
                {...(open.resetId === undefined ? {} : { resetId: open.resetId })}
                userStatus={u.status}
                onClose={() => setOpen(null)}
                onDone={refresh}
              />
            )}
          </>
        )}
      </QueryBoundary>
    </section>
  );
}

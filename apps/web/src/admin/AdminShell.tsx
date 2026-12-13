import { useEffect, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { t } from '../i18n';
import { Button } from '../components/ui/Button';
import { getAdminSession, useAdminState } from './adminSession';
import { mmss } from './format';
import { ta } from './messages';

/** Contagem regressiva da inatividade (15 min); chega a zero e a sessão é encerrada no cliente. */
function IdleTimer() {
  const idleExpiresAt = useAdminState((s) => s.idleExpiresAt);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const left = idleExpiresAt === null ? 0 : idleExpiresAt - now;
  useEffect(() => {
    if (idleExpiresAt !== null && left <= 0) getAdminSession().expire('idle');
  }, [idleExpiresAt, left]);

  const low = left < 60_000;
  return (
    <p className="adm-idle" data-low={low} aria-label={ta('admin.session.idleLabel')}>
      {/* Só o relógio visível muda a cada segundo; o leitor de tela não o anuncia. */}
      <span aria-hidden="true">{ta('admin.session.idle', { time: mmss(left) })}</span>
      <span className="sr-only" role={low ? 'status' : undefined}>
        {low ? ta('admin.session.idle', { time: mmss(left) }) : ''}
      </span>
    </p>
  );
}

export function AdminShell() {
  const admin = useAdminState((s) => s.admin);
  const [busy, setBusy] = useState(false);
  const logout = async () => {
    setBusy(true);
    await getAdminSession().logout();
  };
  const link = ({ isActive }: { isActive: boolean }) =>
    isActive ? 'adm-nav__link is-active' : 'adm-nav__link';

  return (
    <div className="adm-shell">
      <a href="#adm-main" className="sr-only focus:not-sr-only focus:m-2 focus:bg-raised focus:p-3">
        {t('app.skipToContent')}
      </a>
      <header className="adm-header">
        <div className="adm-header__row">
          <p className="adm-brand">
            <span className="adm-badge">{ta('admin.badge')}</span>
            <span className="adm-brand__name">{ta('admin.title')}</span>
          </p>
          <Button variant="secondary" loading={busy} onClick={() => void logout()}>
            {ta('admin.session.logout')}
          </Button>
        </div>
        <div className="adm-header__row adm-header__meta">
          <p className="m-0">
            {admin?.email}{' '}
            <span className="adm-chip">
              {ta(
                admin?.role === 'owner' ? 'admin.session.role.owner' : 'admin.session.role.viewer',
              )}
            </span>
          </p>
          <IdleTimer />
        </div>
        <nav aria-label={ta('admin.nav.label')} className="adm-nav">
          <NavLink to="/usuarios" className={link}>
            {ta('admin.nav.users')}
          </NavLink>
          <NavLink to="/metricas" className={link}>
            {ta('admin.nav.metrics')}
          </NavLink>
          <NavLink to="/auditoria" className={link}>
            {ta('admin.nav.audit')}
          </NavLink>
        </nav>
      </header>
      <main id="adm-main" tabIndex={-1} className="adm-main">
        <Outlet />
      </main>
    </div>
  );
}

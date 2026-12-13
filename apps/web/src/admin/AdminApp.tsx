import { useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AdminLogin } from './AdminLogin';
import { AdminShell } from './AdminShell';
import { getAdminSession, useAdminState } from './adminSession';
import { AuditPage } from './AuditPage';
import { MetricsPage } from './MetricsPage';
import { ta } from './messages';
import { UserDetailPage } from './UserDetailPage';
import { UsersPage } from './UsersPage';

/** Painel administrativo (ADR-0007). Chunk próprio: nada daqui entra no bundle do app. */
export default function AdminApp() {
  const phase = useAdminState((s) => s.phase);

  useEffect(() => {
    if (getAdminSession().store.getState().phase === 'loading') void getAdminSession().restore();
  }, []);

  if (phase === 'loading') {
    return (
      <p role="status" className="adm-state adm-state--page">
        <span className="spinner" aria-hidden="true" /> {ta('admin.loading')}
      </p>
    );
  }
  if (phase === 'anonymous') return <AdminLogin />;

  return (
    <Routes>
      <Route element={<AdminShell />}>
        <Route index element={<Navigate to="usuarios" replace />} />
        <Route path="usuarios" element={<UsersPage />} />
        <Route path="usuarios/:id" element={<UserDetailPage />} />
        <Route path="metricas" element={<MetricsPage />} />
        <Route path="auditoria" element={<AuditPage />} />
        <Route path="*" element={<p className="adm-state">{ta('admin.notFound')}</p>} />
      </Route>
    </Routes>
  );
}

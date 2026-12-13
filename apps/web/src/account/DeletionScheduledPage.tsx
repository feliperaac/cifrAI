import { Navigate } from 'react-router-dom';
import { DeletionScheduledPanel } from './DeletionScheduledPanel';
import { usePendingDeletion } from './deletionStore';

/** `/conta/exclusao-agendada`: sem dado em memória (recarregou a página), volta ao início. */
export function DeletionScheduledPage() {
  const pending = usePendingDeletion();
  if (pending === null) return <Navigate to="/" replace />;
  return <DeletionScheduledPanel email={pending.email} scheduledFor={pending.scheduledFor} />;
}

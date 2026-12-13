import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { DeletionScheduledPanel } from './DeletionScheduledPanel';
import { usePendingDeletion } from './deletionStore';

/** `/conta/exclusao-agendada`: sem dado em memória (recarregou a página), volta ao início. */
export function DeletionScheduledPage() {
  const current = usePendingDeletion();
  // Cancelar limpa o store; guardamos o último valor para o painel seguir montado e mostrar a confirmação.
  const [lastSeen, setLastSeen] = useState(current);
  if (current !== null && current !== lastSeen) setLastSeen(current);
  const pending = current ?? lastSeen;
  if (pending === null) return <Navigate to="/" replace />;
  return <DeletionScheduledPanel email={pending.email} scheduledFor={pending.scheduledFor} />;
}

import type { AdminUserStatus } from '@cifrai/shared';
import { ta } from './messages';

const ICON: Record<AdminUserStatus, string> = { active: '●', disabled: '■', pending_deletion: '▲' };

/** Ícone + texto: a situação nunca depende só da cor. */
export function StatusBadge({ status }: { status: AdminUserStatus }) {
  return (
    <span className="adm-status" data-status={status}>
      <span aria-hidden="true">{ICON[status]} </span>
      {ta(`admin.status.${status}`)}
    </span>
  );
}

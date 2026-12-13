import type { AdminUserDetail } from '@cifrai/shared';
import type { AdminMessageKey } from './messages';

export type ActionId =
  | 'resetProgress'
  | 'undoReset'
  | 'disable'
  | 'enable'
  | 'revokeSessions'
  | 'scheduleDeletion'
  | 'scheduleDeletionNow'
  | 'cancelDeletion';

export interface ActionSpec {
  id: ActionId;
  label: AdminMessageKey;
  warn: AdminMessageKey;
  danger: boolean;
  /** Pede a confirmação extra "não pode ser desfeito". */
  irreversible?: boolean;
  path: (userId: string, resetId?: number) => string;
  immediate?: boolean;
}

export const ACTIONS: Record<ActionId, ActionSpec> = {
  resetProgress: {
    id: 'resetProgress',
    label: 'admin.actions.resetProgress',
    warn: 'admin.dialog.warn.resetProgress',
    danger: true,
    path: (id) => `/users/${id}/reset-progress`,
  },
  undoReset: {
    id: 'undoReset',
    label: 'admin.actions.undoReset',
    warn: 'admin.dialog.warn.undoReset',
    danger: false,
    path: (_id, resetId) => `/progress-resets/${resetId}/undo`,
  },
  disable: {
    id: 'disable',
    label: 'admin.actions.disable',
    warn: 'admin.dialog.warn.disable',
    danger: true,
    path: (id) => `/users/${id}/disable`,
  },
  enable: {
    id: 'enable',
    label: 'admin.actions.enable',
    warn: 'admin.dialog.warn.enable',
    danger: false,
    path: (id) => `/users/${id}/enable`,
  },
  revokeSessions: {
    id: 'revokeSessions',
    label: 'admin.actions.revokeSessions',
    warn: 'admin.dialog.warn.revokeSessions',
    danger: true,
    path: (id) => `/users/${id}/revoke-sessions`,
  },
  scheduleDeletion: {
    id: 'scheduleDeletion',
    label: 'admin.actions.scheduleDeletion',
    warn: 'admin.dialog.warn.scheduleDeletion',
    danger: true,
    path: (id) => `/users/${id}/deletion`,
    immediate: false,
  },
  scheduleDeletionNow: {
    id: 'scheduleDeletionNow',
    label: 'admin.actions.scheduleDeletionNow',
    warn: 'admin.dialog.warn.scheduleDeletionNow',
    danger: true,
    irreversible: true,
    path: (id) => `/users/${id}/deletion`,
    immediate: true,
  },
  cancelDeletion: {
    id: 'cancelDeletion',
    label: 'admin.actions.cancelDeletion',
    warn: 'admin.dialog.warn.cancelDeletion',
    danger: false,
    path: (id) => `/users/${id}/deletion/cancel`,
  },
};

/** Ações que fazem sentido para a situação da conta (o servidor ainda decide e responde 409). */
export function actionsFor(user: Pick<AdminUserDetail, 'status'>): ActionId[] {
  switch (user.status) {
    case 'active':
      return [
        'resetProgress',
        'revokeSessions',
        'disable',
        'scheduleDeletion',
        'scheduleDeletionNow',
      ];
    case 'disabled':
      return ['enable', 'resetProgress', 'scheduleDeletion', 'scheduleDeletionNow'];
    case 'pending_deletion':
      return ['cancelDeletion'];
  }
}

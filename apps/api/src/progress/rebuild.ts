import { localDateOf } from '@cifrai/shared';
import { projectEvents, type ProjectionContext } from './projection.js';
import type { ProgressStateRow, ProgressTx } from './types.js';

/**
 * Reconstroi XP, streak, meta, `daily_activity`, `lesson_progress` e `review_cards` por replay de TODO o log
 * do usuario, com a mesma dobra do sync (`projectEvents`). Chamar dentro de uma transacao que ja travou a linha
 * de `user_progress_state` (`tx.lockState`): serializa contra syncs e resets concorrentes.
 *
 * Usado depois de `bo_undo_progress_reset` (ADR-0007: `rebuild_pending`). Nao mexe em `progress_epoch`, nem em
 * `sync_devices`/`guest_claims`. O chamador limpa `rebuild_pending` (`tx.markRebuilt`).
 */
export async function rebuildUserProjections(
  tx: ProgressTx,
  ctx: ProjectionContext,
  userId: string,
  current: ProgressStateRow,
  now: Date,
): Promise<ProgressStateRow> {
  await tx.clearProjections(userId);
  const events = await tx.replayEvents(userId);
  // Base zerada; a meta diaria vigente fica quando o log nao tem `daily_goal.set` (o reset nao a apaga).
  const base: ProgressStateRow = {
    ...current,
    xpTotal: 0,
    streakCurrent: 0,
    streakBest: 0,
    streakLastDate: null,
  };
  // "Hoje" so limita a janela de reprocessamento por mudanca de meta; com as projecoes vazias nao importa.
  const today = localDateOf(now.toISOString(), 'UTC');
  const next =
    events.length === 0
      ? { ...base, stateVersion: current.stateVersion + 1 }
      : await projectEvents(tx, ctx, userId, base, events, today);
  await tx.saveState(userId, next, now);
  await tx.markRebuilt(userId);
  return next;
}

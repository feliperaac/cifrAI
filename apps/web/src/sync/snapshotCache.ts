import { ProgressResponseSchema, type ProgressResponse } from '@cifrai/shared';
import type { ProgressStorage } from './types';

/** Último estado completo do servidor (`GET /v1/progress`) guardado para abrir offline. */
export async function readSnapshot(
  storage: Pick<ProgressStorage, 'readMeta'>,
): Promise<ProgressResponse | null> {
  const stored = await storage.readMeta('snapshot');
  if (typeof stored !== 'object' || stored === null) return null;
  const parsed = ProgressResponseSchema.safeParse((stored as { snapshot?: unknown }).snapshot);
  return parsed.success ? parsed.data : null;
}

export function snapshotEnvelope(snapshot: ProgressResponse, coversAckSeq: number) {
  return { snapshot, coversAckSeq };
}

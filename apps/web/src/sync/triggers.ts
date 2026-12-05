import type { SyncEngine } from './syncEngine';

export const SYNC_INTERVAL_MS = 60_000;

interface Listenable {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface TriggerEnv {
  win: Listenable;
  doc: Listenable & { readonly visibilityState: string };
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

const browserEnv = (): TriggerEnv => ({
  win: window,
  doc: document,
  setInterval: (fn, ms) => window.setInterval(fn, ms),
  clearInterval: (handle) => window.clearInterval(handle as number),
});

/**
 * Gatilhos do sync: ao iniciar, ao reconectar, ao voltar a aba para visível e periódico leve só com a
 * aba visível. O gatilho "após gravar evento" é o `engine.scheduleAfterWrite()` (debounce no engine).
 * Devolve a função que desliga tudo.
 */
export function startSyncTriggers(
  engine: SyncEngine,
  env: TriggerEnv = browserEnv(),
  intervalMs: number = SYNC_INTERVAL_MS,
): () => void {
  const onOnline = () => void engine.run('online');
  const onOffline = () => engine.noteOffline();
  const onVisibility = () => {
    if (env.doc.visibilityState === 'visible') void engine.run('visible');
  };
  env.win.addEventListener('online', onOnline);
  env.win.addEventListener('offline', onOffline);
  env.doc.addEventListener('visibilitychange', onVisibility);
  const timer = env.setInterval(() => {
    if (env.doc.visibilityState === 'visible') void engine.run('interval');
  }, intervalMs);
  void engine.run('start');
  return () => {
    env.win.removeEventListener('online', onOnline);
    env.win.removeEventListener('offline', onOffline);
    env.doc.removeEventListener('visibilitychange', onVisibility);
    env.clearInterval(timer);
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminApiError, AdminNetworkError } from './adminApi';
import type { AdminMessageKey } from './messages';

export type QueryState<T> =
  { status: 'loading' } | { status: 'error'; key: AdminMessageKey } | { status: 'ready'; data: T };

export function adminErrorKey(err: unknown): AdminMessageKey {
  if (err instanceof AdminNetworkError) return 'admin.error.offline';
  if (err instanceof AdminApiError && err.code === 'ACCESS_DENIED') return 'admin.error.access';
  return 'admin.error';
}

/**
 * Carrega ao montar e quando `key` muda (a chave identifica os parâmetros do pedido). Respostas de pedidos
 * antigos são descartadas; enquanto a chave atual não tem resposta, o estado é `loading` (derivado, sem setState
 * síncrono no efeito).
 */
export function useAdminQuery<T>(
  load: () => Promise<T>,
  key: string,
): { state: QueryState<T>; reload: () => void } {
  const [tick, setTick] = useState(0);
  const [settled, setSettled] = useState<{ key: string; state: QueryState<T> } | null>(null);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const fullKey = `${key}#${tick}`;

  useEffect(() => {
    let alive = true;
    loadRef
      .current()
      .then((data) => alive && setSettled({ key: fullKey, state: { status: 'ready', data } }))
      .catch(
        (err: unknown) =>
          alive &&
          setSettled({ key: fullKey, state: { status: 'error', key: adminErrorKey(err) } }),
      );
    return () => {
      alive = false;
    };
  }, [fullKey]);

  return {
    state: settled?.key === fullKey ? settled.state : { status: 'loading' },
    reload: useCallback(() => setTick((n) => n + 1), []),
  };
}

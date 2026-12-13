import { useCallback, useEffect, useRef, useState } from 'react';
import { adminErrorKey } from './useAdminQuery';
import type { AdminMessageKey } from './messages';

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PagedList<T> {
  status: 'loading' | 'error' | 'ready';
  errorKey: AdminMessageKey | null;
  items: T[];
  hasMore: boolean;
  loadingMore: boolean;
  /** Falha só do "carregar mais": a lista já carregada continua na tela. */
  moreErrorKey: AdminMessageKey | null;
  loadMore: () => void;
  reload: () => void;
}

interface Settled<T> {
  key: string;
  status: 'error' | 'ready';
  errorKey: AdminMessageKey | null;
  items: T[];
  cursor: string | null;
  moreErrorKey: AdminMessageKey | null;
}

/** Lista paginada por cursor opaco; a primeira página recarrega quando `key` (os filtros) muda. */
export function usePagedList<T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  key: string,
): PagedList<T> {
  const [tick, setTick] = useState(0);
  const [settled, setSettled] = useState<Settled<T> | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const fetchRef = useRef(fetchPage);
  useEffect(() => {
    fetchRef.current = fetchPage;
  });
  const fullKey = `${key}#${tick}`;

  useEffect(() => {
    let alive = true;
    fetchRef
      .current(undefined)
      .then((page) => {
        if (alive) {
          setSettled({
            key: fullKey,
            status: 'ready',
            errorKey: null,
            items: page.items,
            cursor: page.nextCursor,
            moreErrorKey: null,
          });
        }
      })
      .catch((err: unknown) => {
        if (alive) {
          setSettled({
            key: fullKey,
            status: 'error',
            errorKey: adminErrorKey(err),
            items: [],
            cursor: null,
            moreErrorKey: null,
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [fullKey]);

  const current = settled?.key === fullKey ? settled : null;
  const cursor = current?.cursor ?? null;

  const loadMore = useCallback(() => {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);
    fetchRef
      .current(cursor)
      .then((page) =>
        setSettled((prev) =>
          prev?.key === fullKey
            ? {
                ...prev,
                items: [...prev.items, ...page.items],
                cursor: page.nextCursor,
                moreErrorKey: null,
              }
            : prev,
        ),
      )
      .catch((err: unknown) =>
        setSettled((prev) =>
          prev?.key === fullKey ? { ...prev, moreErrorKey: adminErrorKey(err) } : prev,
        ),
      )
      .finally(() => setLoadingMore(false));
  }, [cursor, loadingMore, fullKey]);

  return {
    status: current === null ? 'loading' : current.status,
    errorKey: current?.errorKey ?? null,
    items: current?.items ?? [],
    hasMore: cursor !== null,
    loadingMore,
    moreErrorKey: current?.moreErrorKey ?? null,
    loadMore,
    reload: useCallback(() => setTick((n) => n + 1), []),
  };
}

import type { ReactNode } from 'react';
import { ta } from './messages';
import type { PagedList } from './usePagedList';

interface PagedBoundaryProps<T> {
  list: PagedList<T>;
  emptyMessage: string;
  children: (items: T[]) => ReactNode;
}

/** `loading/empty/error` + "Carregar mais" de listas com cursor. */
export function PagedBoundary<T>({ list, emptyMessage, children }: PagedBoundaryProps<T>) {
  if (list.status === 'loading') {
    return (
      <p role="status" className="adm-state">
        <span className="spinner" aria-hidden="true" /> {ta('admin.loading')}
      </p>
    );
  }
  if (list.status === 'error') {
    return (
      <div role="alert" className="adm-state adm-state--error">
        <p className="m-0">
          <span aria-hidden="true">! </span>
          {ta(list.errorKey ?? 'admin.error')}
        </p>
        <button type="button" className="btn" data-variant="secondary" onClick={list.reload}>
          {ta('admin.retry')}
        </button>
      </div>
    );
  }
  if (list.items.length === 0) return <p className="adm-state">{emptyMessage}</p>;
  return (
    <>
      {children(list.items)}
      {list.moreErrorKey !== null && (
        <p role="alert" className="field__error">
          <span aria-hidden="true">! </span>
          {ta(list.moreErrorKey)}
        </p>
      )}
      {list.hasMore && (
        <button
          type="button"
          className="btn"
          data-variant="secondary"
          aria-disabled={list.loadingMore || undefined}
          onClick={() => {
            if (!list.loadingMore) list.loadMore();
          }}
        >
          {list.loadingMore ? ta('admin.loading') : ta('admin.loadMore')}
        </button>
      )}
    </>
  );
}

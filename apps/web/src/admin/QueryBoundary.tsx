import type { ReactNode } from 'react';
import { ta } from './messages';
import type { QueryState } from './useAdminQuery';

interface QueryBoundaryProps<T> {
  state: QueryState<T>;
  onRetry: () => void;
  isEmpty?: (data: T) => boolean;
  emptyMessage?: string;
  children: (data: T) => ReactNode;
}

/** Estados `loading/empty/error` de qualquer bloco do painel. */
export function QueryBoundary<T>({
  state,
  onRetry,
  isEmpty,
  emptyMessage,
  children,
}: QueryBoundaryProps<T>) {
  if (state.status === 'loading') {
    return (
      <p role="status" className="adm-state">
        <span className="spinner" aria-hidden="true" /> {ta('admin.loading')}
      </p>
    );
  }
  if (state.status === 'error') {
    return (
      <div role="alert" className="adm-state adm-state--error">
        <p className="m-0">
          <span aria-hidden="true">! </span>
          {ta(state.key)}
        </p>
        <button type="button" className="btn" data-variant="secondary" onClick={onRetry}>
          {ta('admin.retry')}
        </button>
      </div>
    );
  }
  if (isEmpty?.(state.data) === true) {
    return <p className="adm-state">{emptyMessage ?? ta('admin.empty')}</p>;
  }
  return <>{children(state.data)}</>;
}

import { useId, type InputHTMLAttributes, type ReactNode } from 'react';

interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> {
  label: string;
  error?: string | undefined;
  /** Texto de apoio fixo abaixo do campo (lido junto com o rótulo). */
  hint?: string | undefined;
  /** Botão ao lado do campo (ex.: mostrar senha). */
  action?: ReactNode;
}

export function TextField({ label, error, hint, action, ...input }: TextFieldProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy =
    [hint === undefined ? null : hintId, error === undefined ? null : errorId]
      .filter((v) => v !== null)
      .join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={id} className="field__label">
        {label}
      </label>
      <div className="field__control">
        <input
          {...input}
          id={id}
          className="field__input"
          aria-invalid={error !== undefined || undefined}
          aria-describedby={describedBy}
        />
        {action}
      </div>
      {hint !== undefined && (
        <p id={hintId} className="field__hint">
          {hint}
        </p>
      )}
      {error !== undefined && (
        <p id={errorId} className="field__error">
          <span aria-hidden="true">! </span>
          {error}
        </p>
      )}
    </div>
  );
}

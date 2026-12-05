import { useId, type InputHTMLAttributes, type ReactNode } from 'react';

interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> {
  label: string;
  error?: string | undefined;
  /** Botão ao lado do campo (ex.: mostrar senha). */
  action?: ReactNode;
}

export function TextField({ label, error, action, ...input }: TextFieldProps) {
  const id = useId();
  const errorId = `${id}-error`;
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
          aria-describedby={error === undefined ? undefined : errorId}
        />
        {action}
      </div>
      {error !== undefined && (
        <p id={errorId} className="field__error">
          <span aria-hidden="true">! </span>
          {error}
        </p>
      )}
    </div>
  );
}

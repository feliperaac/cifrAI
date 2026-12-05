import { AppError } from '../errors.js';

const oraNumber = (err: unknown): number | undefined => {
  const n = (err as { errorNum?: unknown } | null)?.errorNum;
  return typeof n === 'number' ? n : undefined;
};

/** Nome da constraint citada em "ORA-00001: unique constraint (SCHEMA.NOME) violated". */
function violatedConstraint(message: string): string | undefined {
  return /unique constraint \((?:[^.()\s]+\.)?([^.()\s]+)\)/i.exec(message)?.[1]?.toUpperCase();
}

/** Compara o NOME inteiro da constraint (nao uma substring): `PK_X` nao casa com `PK_X_OUTRA`. */
export function isUniqueViolationMessage(message: string, constraint: string): boolean {
  return violatedConstraint(message) === constraint.toUpperCase();
}

/** ORA-00001 (violacao de unicidade) da constraint dada, ex.: `UQ_USERS_EMAIL`. */
export function isUniqueViolation(err: unknown, constraint: string): boolean {
  if (oraNumber(err) !== 1) return false;
  return isUniqueViolationMessage(String((err as Error).message), constraint);
}

/** ORA-00060: deadlock detectado. O Oracle desfaz o comando; a transacao inteira e refeita pelo cliente. */
const DEADLOCK_ORA = 60;

const UNAVAILABLE_ORA = new Set([1033, 1034, 3113, 3114, 3135, 12514, 12541, 12537, 12170, 28547]);

/**
 * Mapeia falhas de infraestrutura do Oracle/pool para erro de dominio 503, sem vazar a mensagem
 * original. Outros erros seguem como 500 generico (o handler global registra o detalhe no log).
 */
export function mapOracleError(err: unknown): AppError | undefined {
  const num = oraNumber(err);
  const msg = String((err as Error | undefined)?.message ?? '');
  const poolBusy = msg.startsWith('NJS-040') || msg.startsWith('NJS-047');
  const connectFail = msg.startsWith('NJS-500') || msg.startsWith('NJS-503');
  if (num === DEADLOCK_ORA) {
    return new AppError(503, 'DB_BUSY', 'Servico ocupado. Tente novamente em instantes.', 1);
  }
  if (poolBusy || connectFail || (num !== undefined && UNAVAILABLE_ORA.has(num))) {
    return new AppError(503, 'DB_UNAVAILABLE', 'Servico temporariamente indisponivel.');
  }
  return undefined;
}

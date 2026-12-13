import { AppError } from '../errors.js';

const DOMAIN_CONFLICT: Record<string, string> = {
  ALREADY_DISABLED: 'A conta ja esta desativada.',
  NOT_DISABLED: 'A conta nao esta desativada.',
  PENDING_DELETION: 'A conta tem exclusao agendada; cancele a exclusao antes.',
  ALREADY_SCHEDULED: 'A exclusao ja esta agendada.',
  NOT_SCHEDULED: 'Nao ha exclusao agendada.',
  ALREADY_UNDONE: 'Este reset ja foi desfeito.',
  RESET_PURGED: 'O arquivo deste reset ja foi expurgado.',
  UNDO_WINDOW_EXPIRED: 'O prazo de 30 dias para desfazer este reset passou.',
};

/**
 * Recusa esperada de uma funcao `bo_*` (`{ok:false, code}`) -> erro HTTP. A mensagem nunca repete o motivo digitado nem
 * dado de terceiros. Codigo desconhecido = 403 generico (nao vaza o que o banco devolveu).
 */
export function refusalError(code: string): AppError {
  switch (code) {
    case 'SESSION_INVALID':
      return new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
    case 'STEP_UP_REQUIRED':
      return new AppError(403, 'STEP_UP_REQUIRED', 'Confirme com um novo codigo do autenticador.');
    case 'REASON_INVALID':
      return new AppError(400, 'REASON_INVALID', 'Motivo invalido (10 a 500 caracteres).');
    case 'INVALID_ARGUMENT':
      return new AppError(400, 'INVALID_ARGUMENT', 'Parametros invalidos.');
    case 'USER_NOT_FOUND':
    case 'RESET_NOT_FOUND':
      return new AppError(404, 'NOT_FOUND', 'Registro nao encontrado.');
    default: {
      const msg = DOMAIN_CONFLICT[code];
      if (msg) return new AppError(409, code, msg);
      return new AppError(403, 'FORBIDDEN', 'Operacao nao permitida.');
    }
  }
}

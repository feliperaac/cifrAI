import type { FastifyInstance } from 'fastify';
import { AppError } from './errors.js';

const MAX_DEPTH = 32;

/** Tem U+0000 em alguma string (valor ou chave)? O Postgres recusa NUL em text/varchar (22021). */
export function containsNul(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (value === null || typeof value !== 'object') return false;
  // Profundidade absurda nao e dado legitimo; trata como invalido em vez de estourar a pilha.
  if (depth > MAX_DEPTH) return true;
  if (Array.isArray(value)) return value.some((v) => containsNul(v, depth + 1));
  return Object.entries(value).some(([k, v]) => k.includes('\u0000') || containsNul(v, depth + 1));
}

/**
 * Rejeita com 400 qualquer corpo ou query com U+0000, antes de qualquer rota: sem isto o NUL chegaria ao banco
 * como erro 22021 e viraria 500. Roda depois do parse do JSON (preValidation).
 */
export function registerNulGuard(app: FastifyInstance): void {
  app.addHook('preValidation', async (req) => {
    if (containsNul(req.body) || containsNul(req.query)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Dados invalidos.');
    }
  });
}

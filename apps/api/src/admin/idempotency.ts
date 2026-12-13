import { createHash } from 'node:crypto';
import { ADMIN_IDEMPOTENCY_TTL_SECONDS } from '@cifrai/shared';
import { AppError } from '../errors.js';

export interface IdempotentOutcome<T> {
  value: T;
  /** So desfecho de SUCESSO e guardado; recusa (4xx), erro e 5xx deixam a chave livre para nova tentativa. */
  store: boolean;
}

interface Entry {
  bodyHash: string;
  expiresAt: number;
  result: Promise<IdempotentOutcome<unknown>>;
}

const MAX_ENTRIES = 5_000;

/**
 * `Idempotency-Key` das acoes administrativas, em memoria do processo (uma replica, como os demais limites do admin; ver
 * ADR-0004 §4). Mesma chave + mesmo corpo = a mesma resposta, sem repetir o efeito (requisicoes concorrentes dividem a
 * mesma promessa); mesma chave com corpo diferente = 409. A chave e do administrador (outro admin nao enxerga nem colide).
 * Limite: nao sobrevive a reinicio nem vale entre replicas; as funcoes `bo_*` seguem recusando o repeteco de estado
 * (ALREADY_DISABLED etc.), mas reset/undo repetidos pos-reinicio dependem do estado do banco, nao desta chave.
 */
export class IdempotencyCache {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now) {}

  static hashRequest(method: string, path: string, body: unknown): string {
    return createHash('sha256')
      .update(JSON.stringify([method, path, body]))
      .digest('hex');
  }

  async run<T>(
    adminId: string,
    key: string,
    bodyHash: string,
    fn: () => Promise<IdempotentOutcome<T>>,
  ): Promise<T> {
    const t = this.now();
    this.sweep(t);
    const id = `${adminId}:${key}`;
    const hit = this.entries.get(id);
    if (hit) {
      if (hit.bodyHash !== bodyHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'Esta Idempotency-Key ja foi usada com outra requisicao.',
        );
      }
      return (await hit.result).value as T;
    }
    const result = fn();
    this.entries.set(id, {
      bodyHash,
      expiresAt: t + ADMIN_IDEMPOTENCY_TTL_SECONDS * 1000,
      result,
    });
    try {
      const out = await result;
      if (!out.store) this.entries.delete(id);
      return out.value;
    } catch (err) {
      this.entries.delete(id);
      throw err;
    }
  }

  private sweep(t: number): void {
    if (this.entries.size < MAX_ENTRIES) return;
    for (const [k, e] of this.entries) if (e.expiresAt <= t) this.entries.delete(k);
    // Ainda cheio: descarta as mais antigas (ordem de insercao do Map). Perde-se so a protecao de repeticao delas.
    for (const k of this.entries.keys()) {
      if (this.entries.size < MAX_ENTRIES) break;
      this.entries.delete(k);
    }
  }
}

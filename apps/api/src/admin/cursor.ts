import { z } from 'zod';
import { InvalidCursorError } from './types.js';

/** Instante com microssegundos como TEXTO (timestamptz do Postgres tem 6 casas; `Date` do JS perde 3 e quebraria o keyset). */
const CursorSchema = z.object({
  t: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  i: z.union([z.uuid(), z.string().regex(/^\d{1,18}$/)]),
});
export type Cursor = z.infer<typeof CursorSchema>;

export const encodeCursor = (c: Cursor): string =>
  Buffer.from(JSON.stringify({ t: c.t, i: c.i })).toString('base64url');

/** O cursor e opaco para o cliente e revalidado aqui: adulterado = `InvalidCursorError` (400), nunca SQL. */
export function decodeCursor(raw: string, kind: 'uuid' | 'bigint'): Cursor {
  try {
    const parsed = CursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    // O tipo do id e conferido por consulta: id de outro tipo iria virar erro 22P02 no banco.
    if (parsed.success && (kind === 'uuid') === parsed.data.i.includes('-')) return parsed.data;
  } catch {
    // cai no erro abaixo
  }
  throw new InvalidCursorError();
}

const SeqCursorSchema = z.object({ s: z.string().regex(/^[1-9]\d{0,15}$/) });

/** Cursor da auditoria (`chain_seq`): opaco ao cliente, revalidado aqui (adulterado = 400, nunca chega ao SQL). */
export const encodeSeqCursor = (seq: number): string =>
  Buffer.from(JSON.stringify({ s: String(seq) })).toString('base64url');

export function decodeSeqCursor(raw: string): number {
  try {
    const parsed = SeqCursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    if (parsed.success) {
      const n = Number(parsed.data.s);
      if (Number.isSafeInteger(n)) return n;
    }
  } catch {
    // cai no erro abaixo
  }
  throw new InvalidCursorError();
}

import { z } from 'zod';
import { EmailSchema, GOOGLE_CREDENTIAL_MAX_LENGTH, LoginPasswordSchema } from './auth.js';

/** Palavra que o titular digita para confirmar a exclusão (ADR-0007, decisão 8). Comparação exata. */
export const DELETION_CONFIRMATION_WORD = 'EXCLUIR';
/** Janela de arrependimento padrão (dias). */
export const DELETION_WINDOW_DAYS = 7;

/** Reautenticação: exatamente uma prova, a senha ou o ID token do Google (conta só-Google). */
const proofFields = {
  password: LoginPasswordSchema.optional(),
  credential: z.string().min(1).max(GOOGLE_CREDENTIAL_MAX_LENGTH).optional(),
};
const hasExactlyOneProof = (v: {
  password?: string | undefined;
  credential?: string | undefined;
}) => (v.password !== undefined) !== (v.credential !== undefined);
const PROOF_MESSAGE = 'Informe a senha ou a credencial do Google (apenas uma).';

/** `POST /v1/account/deletion` (sessão válida + reautenticação + palavra de confirmação). */
export const DeletionRequestSchema = z
  .object({
    confirmation: z.literal(DELETION_CONFIRMATION_WORD, {
      error: `Digite ${DELETION_CONFIRMATION_WORD} para confirmar.`,
    }),
    /** true = sem janela de arrependimento; a execução ocorre na próxima rodada do executor. */
    immediate: z.boolean().default(false),
    ...proofFields,
  })
  .refine(hasExactlyOneProof, { message: PROOF_MESSAGE });
export type DeletionRequest = z.infer<typeof DeletionRequestSchema>;

/**
 * `DELETE /v1/account/deletion`: sem sessão (a conta em exclusão não tem sessão). Senha exige `email`; o ID token do
 * Google identifica a conta pelo `sub`.
 */
export const DeletionCancelRequestSchema = z
  .object({ email: EmailSchema.optional(), ...proofFields })
  .refine(hasExactlyOneProof, { message: PROOF_MESSAGE })
  .refine((v) => v.password === undefined || v.email !== undefined, {
    message: 'Informe o e-mail.',
    path: ['email'],
  });
export type DeletionCancelRequest = z.infer<typeof DeletionCancelRequestSchema>;

export const DeletionScheduledResponseSchema = z.object({
  status: z.literal('scheduled'),
  /** Quando a conta será apagada (UTC); com `immediate`, o instante do pedido. */
  scheduledFor: z.iso.datetime(),
  immediate: z.boolean(),
});
export type DeletionScheduledResponse = z.infer<typeof DeletionScheduledResponseSchema>;

export const DeletionCancelledResponseSchema = z.object({ status: z.literal('cancelled') });
export type DeletionCancelledResponse = z.infer<typeof DeletionCancelledResponseSchema>;

/** Códigos novos da exclusão (além de ACCOUNT_PENDING_DELETION, INVALID_CREDENTIALS e RATE_LIMITED). */
export const ACCOUNT_DELETION_ERROR_CODES = [
  /** Cancelamento sem exclusão pendente. */
  'DELETION_NOT_PENDING',
  /** Fora da janela (já vencida/imediata) ou pedida pelo suporte: não cancelável pelo titular. */
  'DELETION_NOT_CANCELLABLE',
] as const;
export type AccountDeletionErrorCode = (typeof ACCOUNT_DELETION_ERROR_CODES)[number];

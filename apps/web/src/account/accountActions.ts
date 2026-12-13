import type { AuthUser } from '@cifrai/shared';
import { ApiError, NetworkError, isAccountBlocked } from '../sync/apiClient';
import {
  clearAccountData,
  discardGuestProgress,
  getSyncRuntime,
  startFreshGuest,
} from '../sync/runtime';
import { showProgressResetNotice } from '../sync/progressNotice';
import { readSnapshot } from '../sync/snapshotCache';
import { accountStore } from './accountStore';

/**
 * Abertura do app: confirma a sessão em `GET /v1/auth/me`. Sem rede (ou erro do servidor) NÃO desloga:
 * o modo persistido continua valendo e o outbox segue seguro. Só um 401 marca a sessão como expirada
 * (o outbox fica; entrar de novo na mesma conta reativa).
 */
export async function restoreSession(): Promise<void> {
  const { api, session, engine, storage } = getSyncRuntime();
  try {
    const { user, progressEpoch } = await api.me();
    const result = await session.getState().signIn(user.id);
    if (result.ok) {
      // ADR-0007: cache de uma época anterior = reset/desfazer do suporte; descarta e baixa o estado novo.
      const cached = await readSnapshot(storage);
      if (cached !== null && cached.state.progressEpoch < progressEpoch) {
        await storage.resetAccountProgress();
        showProgressResetNotice();
      }
      accountStore.setState({ phase: 'ready', user });
      await engine.refreshCounts();
      void engine.run('start');
      return;
    }
    // Outbox pendente de outra conta: não envia ao usuário errado; a UI de entrada trata.
    accountStore.setState({ phase: 'ready', user: null });
  } catch (err) {
    if (
      ((err instanceof ApiError && err.status === 401) || isAccountBlocked(err)) &&
      session.getState().mode === 'account'
    ) {
      await session.getState().markExpired();
    }
    accountStore.setState({ phase: 'ready', user: null });
  }
}

export type AuthOutcome =
  | { kind: 'done'; user: AuthUser; guestPending: number }
  /** O outbox deste aparelho é de OUTRA conta e tem eventos não enviados. */
  | { kind: 'other-account-pending'; pending: number };

/** Depois de login/cadastro bem-sucedido: liga a sessão local e informa se há progresso de convidado. */
export async function completeAuth(user: AuthUser): Promise<AuthOutcome> {
  const { session, engine, storage } = getSyncRuntime();
  const result = await session.getState().signIn(user.id);
  if (!result.ok) return { kind: 'other-account-pending', pending: result.pending };
  accountStore.setState({ phase: 'ready', user });
  await engine.refreshCounts();
  const { guest } = await storage.counts();
  return { kind: 'done', user, guestPending: guest };
}

/** Escolha "descartar" do aviso de outra conta: apaga o outbox alheio e entra. */
export async function discardOtherAccountAndEnter(user: AuthUser): Promise<AuthOutcome> {
  await clearAccountData({ discardPending: true });
  return completeAuth(user);
}

/** Desiste de entrar: encerra a sessão do servidor que acabou de abrir. */
export async function cancelSignIn(): Promise<void> {
  try {
    await getSyncRuntime().api.logout();
  } catch {
    // Sem rede: o cookie fica; a próxima abertura revalida e o aviso reaparece.
  }
  accountStore.setState({ user: null });
}

export type ClaimOutcome = { remaining: number };

/** "Levar": envia o outbox do convidado com `guestClaim`. `remaining > 0` = tentar de novo. */
export async function claimGuestProgress(): Promise<ClaimOutcome> {
  const { remaining } = await getSyncRuntime().engine.claimGuest();
  return { remaining };
}

export async function discardGuest(): Promise<void> {
  await discardGuestProgress();
}

export type LogoutOutcome =
  | { kind: 'done' }
  /** Há eventos da conta ainda não enviados: pedir confirmação ou sincronizar antes. */
  | { kind: 'pending'; pending: number }
  | { kind: 'offline' };

/**
 * Logout seguro. Ordem: (1) tenta sincronizar o que falta, (2) bloqueia se restar pendência sem
 * confirmação, (3) encerra a sessão NO SERVIDOR (o cookie é HttpOnly: sem isso ele continuaria valendo e
 * o próximo `/me` restauraria a conta), (4) só então apaga os dados locais e gera `guestId`/`deviceId` novos.
 */
export async function logout(options: { discardPending?: boolean } = {}): Promise<LogoutOutcome> {
  const { api, engine, storage } = getSyncRuntime();
  if (options.discardPending !== true) {
    await engine.run('manual');
    const { account } = await storage.counts();
    if (account > 0) return { kind: 'pending', pending: account };
  }
  try {
    await api.logout();
  } catch (err) {
    if (err instanceof NetworkError) return { kind: 'offline' };
    throw err;
  }
  await clearAccountData({ discardPending: true });
  await startFreshGuest();
  accountStore.setState({ phase: 'ready', user: null });
  return { kind: 'done' };
}

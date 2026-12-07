import { SYNC_MAX_EVENTS, SYNC_REJECT_CODES, type SyncResult } from '@cifrai/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from './apiClient';
import { createSessionStore, type SessionStore } from './session';
import { createMemoryStorage } from './storage';
import { createSyncEngine, takeBatch, type SyncEngine, type SyncEngineDeps } from './syncEngine';
import {
  addLesson,
  fakeApi,
  idsOf,
  lessonRecord,
  snapshotOf,
  syncState,
  type FakeApi,
} from './testSupport';
import type { ProgressStorage } from './types';

interface Harness {
  storage: ProgressStorage;
  session: SessionStore;
  engine: SyncEngine;
  api: FakeApi;
  net: { online: boolean };
}

async function setup(
  api: FakeApi = fakeApi(),
  options: { mode?: 'account' | 'guest'; deps?: Partial<SyncEngineDeps> } = {},
): Promise<Harness> {
  const storage = createMemoryStorage();
  const session = createSessionStore(storage);
  if (options.mode !== 'guest') await session.getState().signIn('user-1');
  const net = { online: true };
  const engine = createSyncEngine({
    storage,
    api,
    session,
    lock: async (fn) => ({ ran: true, value: await fn() }),
    isOnline: () => net.online,
    random: () => 0.5,
    timeZone: () => 'America/Rio_Branco',
    ...options.deps,
  });
  return { storage, session, engine, api, net };
}

const status = (h: Harness) => h.engine.status.getState();

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-15T15:00:00.000Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('convidado', () => {
  it('NÃO envia nada ao servidor (ADR-0002 item 7), mesmo com eventos e rede', async () => {
    const h = await setup(fakeApi(), { mode: 'guest' });
    await addLesson(h.storage, 'guest');
    await h.engine.run('manual');
    expect(h.api.syncCalls).toHaveLength(0);
    expect(h.api.progressCalls).toBe(0);
    expect(status(h)).toMatchObject({ status: 'idle', mode: 'guest', guestLocal: 1, pending: 0 });
  });

  it('com conta, o outbox do convidado só sai no claim explícito', async () => {
    const h = await setup();
    await addLesson(h.storage, 'guest');
    await h.engine.run('manual');
    expect(h.api.syncCalls).toHaveLength(0);

    const result = await h.engine.claimGuest();
    expect(result).toEqual({ remaining: 0, status: 'idle' });
    expect(h.api.syncCalls).toHaveLength(1);
    const { guestId } = await h.storage.identity();
    expect(h.api.syncCalls[0]?.guestClaim).toEqual({ guestId });
    expect(await h.storage.list('guest')).toEqual([]);
    // 1º GET (sem snapshot) + 1 GET após o claim: confirmados exigem reconfirmar com o servidor
    expect(h.api.progressCalls).toBe(2);
  });

  it('claim: GUEST_CLAIM_LIMIT vai para a quarentena e o claim termina', async () => {
    const api = fakeApi((req) =>
      req.events.map((e) => ({
        eventId: e['eventId'] as string,
        status: 'rejected' as const,
        code: 'GUEST_CLAIM_LIMIT' as const,
      })),
    );
    const h = await setup(api);
    await addLesson(h.storage, 'guest');
    expect(await h.engine.claimGuest()).toMatchObject({ remaining: 0 });
    expect((await h.storage.listQuarantine())[0]).toMatchObject({
      scope: 'guest',
      code: 'GUEST_CLAIM_LIMIT',
    });
  });

  it('claim interrompido por erro de rede é retomado e não duplica', async () => {
    let call = 0;
    const api = fakeApi(() => {
      call += 1;
      if (call === 1) throw new NetworkError();
      return undefined;
    });
    const h = await setup(api);
    await addLesson(h.storage, 'guest');
    expect((await h.engine.claimGuest()).remaining).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await h.storage.counts()).toMatchObject({ guest: 0 });
    expect(h.api.syncCalls).toHaveLength(2);
  });
});

describe('envio da conta', () => {
  it('accepted e duplicate saem do outbox; o snapshot é buscado com o fuso do aparelho', async () => {
    const h = await setup();
    const a = await addLesson(h.storage, 'account');
    const b = await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(h.api.syncCalls).toHaveLength(1);
    expect(h.api.syncCalls[0]?.events.map((e) => e['eventId'])).toEqual([a, b]);
    expect(h.api.syncCalls[0]?.deviceId).toBe((await h.storage.identity()).deviceId);
    expect(await h.storage.list('account')).toEqual([]);
    expect(h.api.progressCalls).toBe(1);
    expect(status(h)).toMatchObject({ status: 'idle', pending: 0, quarantined: 0 });
    expect(status(h).lastSyncedAt).toBe('2026-11-15T15:00:00.000Z');
  });

  it('reenvio idempotente: resposta perdida, o servidor responde duplicate e o evento sai sem repetir', async () => {
    let lost = true;
    const base = fakeApi();
    const api: FakeApi = {
      ...base,
      sync: async (req) => {
        const res = await base.sync(req);
        if (lost) {
          lost = false;
          throw new NetworkError(); // o servidor gravou, mas a resposta nunca chegou
        }
        return res;
      },
    };
    const h = await setup(api);
    const id = await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(status(h).status).toBe('error');
    expect(idsOf(await h.storage.list('account'))).toEqual([id]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await h.storage.list('account')).toEqual([]);
    expect(base.syncCalls.map((c) => c.events.length)).toEqual([1, 1]);
    // o mesmo eventId nos dois envios: o servidor deduplica
    expect(base.syncCalls[0]?.events[0]?.['eventId']).toBe(
      base.syncCalls[1]?.events[0]?.['eventId'],
    );
    expect(await h.storage.listUnreflected()).toHaveLength(0); // snapshot já cobriu
    expect(status(h).status).toBe('idle');
  });

  it('lote maior que 100 sai em várias requisições, em ordem e sem perder nenhum', async () => {
    const h = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 250; i += 1) ids.push(await addLesson(h.storage, 'account'));
    await h.engine.run('manual');
    expect(h.api.syncCalls.map((c) => c.events.length)).toEqual([100, 100, 50]);
    expect(h.api.syncCalls.flatMap((c) => c.events.map((e) => e['eventId']))).toEqual(ids);
    expect((await h.storage.counts()).account).toBe(0);
    expect(h.api.progressCalls).toBe(1);
  });

  it('takeBatch respeita 100 eventos e o limite de bytes', async () => {
    const records = Array.from({ length: 150 }, (_, i) =>
      lessonRecord(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, {
        deviceId: 'd',
        clientSeq: i + 1,
      }),
    );
    expect(takeBatch(records)).toHaveLength(SYNC_MAX_EVENTS);
    const one = JSON.stringify(records[0]?.event).length;
    expect(takeBatch(records, 100, one * 3 + 10)).toHaveLength(3);
    expect(takeBatch(records, 100, 1)).toHaveLength(1); // um evento sempre sai, mesmo acima do teto
  });

  it('413 reduz o lote pela metade e tenta de novo', async () => {
    const api = fakeApi((req) => {
      if (req.events.length > 10) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'grande');
      return undefined;
    });
    const h = await setup(api);
    for (let i = 0; i < 40; i += 1) await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(h.api.syncCalls.map((c) => c.events.length)).toEqual([40, 20, 10, 10, 10, 10]);
    expect((await h.storage.counts()).account).toBe(0);
  });

  it('resposta sem resultado para algum evento: mantém o evento e entra em backoff (sem laço)', async () => {
    const api = fakeApi(() => []);
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(h.api.syncCalls).toHaveLength(1);
    expect(status(h).status).toBe('error');
    expect((await h.storage.counts()).account).toBe(1);
  });
});

describe('rejeições definitivas (quarentena)', () => {
  // PROGRESS_RESET tem tratamento proprio (cache e quarentena sao limpos): ver 'reset de progresso' abaixo.
  it.each(SYNC_REJECT_CODES.filter((code) => code !== 'PROGRESS_RESET'))(
    '%s: sai do outbox e fica guardado com o motivo',
    async (code) => {
      const api = fakeApi((req) =>
        req.events.map((e) => ({ eventId: e['eventId'] as string, status: 'rejected', code })),
      );
      const h = await setup(api);
      const id = await addLesson(h.storage, 'account');
      await h.engine.run('manual');
      expect(await h.storage.list('account')).toEqual([]);
      const quarantine = await h.storage.listQuarantine();
      expect(quarantine).toHaveLength(1);
      expect(quarantine[0]).toMatchObject({ eventId: id, code, scope: 'account' });
      expect(quarantine[0]?.record.event.eventId).toBe(id);
      expect(status(h)).toMatchObject({ status: 'idle', quarantined: 1, pending: 0 });
      expect(api.syncCalls).toHaveLength(1); // não tenta de novo
    },
  );

  it('lote misto: aceitos e duplicados saem, o rejeitado vai à quarentena', async () => {
    let ids: string[] = [];
    const api = fakeApi((req) => {
      ids = req.events.map((e) => e['eventId'] as string);
      const results: SyncResult[] = [
        { eventId: ids[0]!, status: 'accepted' },
        { eventId: ids[1]!, status: 'duplicate' },
        { eventId: ids[2]!, status: 'rejected', code: 'UNKNOWN_CONTENT_REF' },
        { eventId: ids[3]!, status: 'accepted', code: 'IMPLAUSIBLE_DURATION' },
      ];
      return results;
    });
    const h = await setup(api);
    for (let i = 0; i < 4; i += 1) await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(await h.storage.list('account')).toEqual([]);
    expect((await h.storage.listQuarantine()).map((q) => q.eventId)).toEqual([ids[2]]);
    expect(await h.storage.listUnreflected()).toEqual([]); // snapshot já cobriu os 3 confirmados
    expect(await h.storage.currentAckSeq()).toBe(3);
  });
});

describe('401 e sessão', () => {
  it('marca a sessão como expirada, para sem agendar nada e NÃO apaga o outbox', async () => {
    const api = fakeApi(() => {
      throw new ApiError(401, 'UNAUTHORIZED', 'Sessão inválida.');
    });
    const h = await setup(api);
    const id = await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(status(h)).toMatchObject({ status: 'session-expired', mode: 'expired', pending: 1 });
    expect(h.session.getState().mode).toBe('expired');
    expect(idsOf(await h.storage.list('account'))).toEqual([id]);
    expect(await h.storage.readMeta('session')).toMatchObject({
      mode: 'expired',
      userId: 'user-1',
    });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await h.engine.run('online');
    expect(api.syncCalls).toHaveLength(1); // nenhuma tentativa nova
  });

  it.each(['ACCOUNT_DISABLED', 'ACCOUNT_PENDING_DELETION'])(
    '403 %s para como sessão expirada, sem retentativas e sem apagar o outbox',
    async (code) => {
      const api = fakeApi(() => {
        throw new ApiError(403, code, 'conta bloqueada');
      });
      const h = await setup(api);
      const id = await addLesson(h.storage, 'account');
      await h.engine.run('manual');
      expect(status(h)).toMatchObject({ status: 'session-expired', mode: 'expired', pending: 1 });
      expect(idsOf(await h.storage.list('account'))).toEqual([id]);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await h.engine.run('online');
      expect(api.syncCalls).toHaveLength(1);
    },
  );

  it('novos eventos com a sessão expirada continuam indo para o outbox da conta e saem após novo login', async () => {
    let reject = true;
    const base = fakeApi();
    const api: FakeApi = {
      ...base,
      sync: (req) => {
        if (reject) return Promise.reject(new ApiError(401, 'UNAUTHORIZED', 'x'));
        return base.sync(req);
      },
    };
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    reject = false;
    expect(await h.session.getState().signIn('user-1')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    await h.engine.run('manual');
    expect((await h.storage.counts()).account).toBe(0);
    expect(status(h).status).toBe('idle');
  });

  it('login de OUTRA conta com eventos pendentes é recusado (não envia ao usuário errado)', async () => {
    const h = await setup();
    await addLesson(h.storage, 'account');
    expect(await h.session.getState().signIn('user-2')).toEqual({
      ok: false,
      reason: 'other-account-pending',
      pending: 1,
    });
    expect(h.session.getState().userId).toBe('user-1');
  });
});

describe('falhas transitórias: backoff, Retry-After e laço', () => {
  it('5xx: backoff exponencial com jitter, sem laço apertado', async () => {
    let calls = 0;
    const api = fakeApi(() => {
      calls += 1;
      if (calls < 4) throw new ApiError(500, 'INTERNAL', 'falha');
      return undefined;
    });
    const h = await setup(api); // random = 0.5
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(calls).toBe(1);
    expect(status(h)).toMatchObject({ status: 'error', nextRetryAt: Date.now() + 1_500 });

    await vi.advanceTimersByTimeAsync(1_499);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(status(h).nextRetryAt).toBe(Date.now() + 3_000);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(calls).toBe(4);
    expect(status(h)).toMatchObject({ status: 'idle', pending: 0, nextRetryAt: null });
  });

  it('503 DB_BUSY com Retry-After: espera pelo menos o que o servidor pediu', async () => {
    let calls = 0;
    const api = fakeApi(() => {
      calls += 1;
      if (calls === 1) throw new ApiError(503, 'DB_BUSY', 'ocupado', 30_000);
      return undefined;
    });
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(status(h).nextRetryAt).toBe(Date.now() + 30_000);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(status(h).status).toBe('idle');
  });

  it('429 com Retry-After: gatilhos (online, visível, escrita) antes do prazo não chamam a API', async () => {
    let calls = 0;
    const api = fakeApi(() => {
      calls += 1;
      if (calls === 1) throw new ApiError(429, 'RATE_LIMITED', 'devagar', 20_000);
      return undefined;
    });
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    await vi.advanceTimersByTimeAsync(5_000);
    await h.engine.run('online');
    await h.engine.run('visible');
    await h.engine.run('write');
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toBe(2);
  });

  it('reconectar (online) dispensa o backoff exponencial, mas não o Retry-After', async () => {
    let calls = 0;
    const api = fakeApi(() => {
      calls += 1;
      if (calls === 1) throw new ApiError(500, 'INTERNAL', 'x');
      return undefined;
    });
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(calls).toBe(1);
    await h.engine.run('online'); // sem esperar os 1,5 s
    expect(calls).toBe(2);
    expect(status(h).status).toBe('idle');
  });

  it('erro de rede com o aparelho online entra em backoff; offline só aguarda o evento online', async () => {
    let calls = 0;
    const api = fakeApi(() => {
      calls += 1;
      throw new NetworkError();
    });
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(status(h)).toMatchObject({ status: 'error' });
    expect(status(h).nextRetryAt).not.toBeNull();

    h.net.online = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(status(h).status).toBe('offline');
    const before = calls;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toBe(before);
  });

  it('resposta fora do contrato é tratada como falha transitória e preserva o outbox', async () => {
    const api = fakeApi(() => {
      throw new ApiError(200, 'BAD_RESPONSE', 'fora do contrato');
    });
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(status(h).status).toBe('error');
    expect((await h.storage.counts()).account).toBe(1);
  });
});

describe('offline e reconexão', () => {
  it('offline: não chama a API, mostra "offline" e conta os pendentes', async () => {
    const h = await setup();
    h.net.online = false;
    await addLesson(h.storage, 'account');
    await addLesson(h.storage, 'account');
    await h.engine.run('write');
    expect(h.api.syncCalls).toHaveLength(0);
    expect(status(h)).toMatchObject({ status: 'offline', pending: 2 });
  });

  it('ao reconectar envia tudo e volta a "idle"', async () => {
    const h = await setup();
    h.net.online = false;
    await addLesson(h.storage, 'account');
    await h.engine.run('write');
    h.net.online = true;
    await h.engine.run('online');
    expect(h.api.syncCalls).toHaveLength(1);
    expect(status(h)).toMatchObject({ status: 'idle', pending: 0 });
  });
});

describe('um sync por vez', () => {
  it('duas chamadas simultâneas viram uma só requisição', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const api = fakeApi(async () => {
      await gate;
      return undefined;
    });
    const h = await setup(api);
    await addLesson(h.storage, 'account');
    const first = h.engine.run('manual');
    const second = h.engine.run('online');
    await vi.advanceTimersByTimeAsync(0);
    release();
    await Promise.all([first, second]);
    expect(api.syncCalls).toHaveLength(1);
    expect((await h.storage.counts()).account).toBe(0);
  });

  it('evento gravado durante o envio sai na mesma rodada, sem duplicar', async () => {
    let first = true;
    const ref: { storage?: ProgressStorage } = {};
    const api = fakeApi(async () => {
      if (first && ref.storage) {
        first = false;
        await addLesson(ref.storage, 'account');
      }
      return undefined;
    });
    const h = await setup(api);
    ref.storage = h.storage;
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(api.syncCalls.map((c) => c.events.length)).toEqual([1, 1]);
    expect((await h.storage.counts()).account).toBe(0);
  });

  it('lock entre abas ocupado: não envia e não quebra', async () => {
    const h = await setup(fakeApi(), { deps: { lock: () => Promise.resolve({ ran: false }) } });
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(h.api.syncCalls).toHaveLength(0);
    expect(status(h).pending).toBe(1);
  });
});

describe('gatilhos de escrita', () => {
  it('debounce: várias gravações seguidas geram um único envio', async () => {
    const h = await setup();
    await addLesson(h.storage, 'account');
    h.engine.scheduleAfterWrite();
    await vi.advanceTimersByTimeAsync(1_000);
    await addLesson(h.storage, 'account');
    h.engine.scheduleAfterWrite();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(h.api.syncCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.api.syncCalls).toHaveLength(1);
    expect(h.api.syncCalls[0]?.events).toHaveLength(2);
  });
});

describe('reconciliação com o servidor', () => {
  it('sem snapshot busca o estado; sem novidade e sem eventos não repete o GET', async () => {
    const h = await setup();
    await h.engine.run('start');
    expect(h.api.progressCalls).toBe(1);
    await h.engine.run('write');
    await h.engine.run('interval');
    expect(h.api.progressCalls).toBe(1);
  });

  it('rotina (aba visível, online) atualiza o estado no máximo a cada 60 s', async () => {
    const h = await setup();
    await h.engine.run('start');
    await vi.advanceTimersByTimeAsync(30_000);
    await h.engine.run('visible');
    expect(h.api.progressCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await h.engine.run('visible');
    expect(h.api.progressCalls).toBe(2);
  });

  it('estado novo do servidor (stateVersion) é buscado após o envio e substitui o cache', async () => {
    let version = 1;
    const base = fakeApi(
      (req) => req.events.map((e) => ({ eventId: e['eventId'] as string, status: 'duplicate' })),
      () => snapshotOf({ state: syncState({ stateVersion: version }) }),
    );
    const api: FakeApi = {
      ...base,
      sync: async (req) => ({
        ...(await base.sync(req)),
        state: syncState({ stateVersion: version }),
      }),
    };
    const h = await setup(api);
    await h.engine.run('start');
    expect(base.progressCalls).toBe(1);
    // outro aparelho mudou o estado; o próximo envio (duplicate) já força o refresh por ter confirmados
    version = 7;
    await addLesson(h.storage, 'account');
    await h.engine.run('write');
    expect(base.progressCalls).toBe(2);
    expect(await h.storage.readMeta('snapshot')).toMatchObject({
      snapshot: { state: { stateVersion: 7 } },
    });
  });

  it('o snapshot cobre os confirmados anteriores à busca e libera a estimativa local', async () => {
    const h = await setup();
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(await h.storage.listUnreflected()).toEqual([]);
    expect((await h.storage.readMeta('snapshot')) as object).toHaveProperty('coversAckSeq', 1);
  });

  it('falha ao buscar o snapshot mantém os confirmados como "por cima" (sem sumir XP)', async () => {
    const base = fakeApi();
    const api: FakeApi = {
      ...base,
      progress: () => Promise.reject(new NetworkError()),
    };
    const h = await setup(api);
    const id = await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(await h.storage.list('account')).toEqual([]);
    expect(idsOf(await h.storage.listUnreflected())).toEqual([id]);
    expect(status(h).status).toBe('error');
  });
});

describe('reset de progresso (ADR-0007)', () => {
  const resetAll = (req: { events: Record<string, unknown>[] }): SyncResult[] =>
    req.events.map((e) => ({
      eventId: e['eventId'] as string,
      status: 'rejected',
      code: 'PROGRESS_RESET',
    }));

  it('época antiga: manda a época do cache; com PROGRESS_RESET limpa cache e quarentena e baixa o estado novo, sem perder escrita posterior', async () => {
    let epoch = 0;
    let rejectAll = false;
    const api = fakeApi(
      (req) => (rejectAll ? resetAll(req) : undefined),
      () => snapshotOf({ state: syncState({ progressEpoch: epoch }) }),
    );
    const h = await setup(api);
    await h.engine.run('manual'); // sem eventos: só baixa o snapshot (época 0)
    expect(await readSnapshotEpoch(h.storage)).toBe(0);

    // O servidor reiniciou o progresso (época 1); o aparelho ainda não sabe.
    epoch = 1;
    rejectAll = true;
    const offline = await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(api.syncCalls[0]).toMatchObject({ progressEpoch: 0 });
    // fila e quarentena limpas só depois da confirmação do servidor; cache já é o da época nova
    expect(await h.storage.list('account')).toEqual([]);
    expect(await h.storage.listQuarantine()).toEqual([]);
    expect(await readSnapshotEpoch(h.storage)).toBe(1);
    expect(await h.storage.listUnreflected()).toEqual([]);
    expect(status(h)).toMatchObject({ status: 'idle', pending: 0, quarantined: 0 });

    // próximo envio já usa a época nova e o evento escrito depois do reset é aceito
    rejectAll = false;
    const later = await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(api.syncCalls.at(-1)).toMatchObject({ progressEpoch: 1 });
    expect(await h.storage.list('account')).toEqual([]);
    expect(await h.storage.listQuarantine()).toEqual([]);
    expect(api.syncCalls.at(-1)?.events.map((e) => e['eventId'])).toEqual([later]);
    expect(offline).not.toBe(later);
  });

  it('sem confirmação do servidor (rede cai) NADA é apagado: fila e cache ficam como estavam', async () => {
    const api = fakeApi(
      () => {
        throw new NetworkError();
      },
      () => snapshotOf(),
    );
    const h = await setup(api);
    await h.storage.writeMeta('snapshot', { snapshot: snapshotOf(), coversAckSeq: 0 });
    const id = await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(idsOf(await h.storage.list('account'))).toEqual([id]);
    expect(await readSnapshotEpoch(h.storage)).toBe(0);
  });

  it('cache antigo sem progressEpoch vale época 0', async () => {
    const api = fakeApi();
    const h = await setup(api);
    const legacyState: Record<string, unknown> = { ...syncState() };
    delete legacyState['progressEpoch'];
    await h.storage.writeMeta('snapshot', {
      snapshot: { ...snapshotOf(), state: legacyState },
      coversAckSeq: 0,
    });
    await addLesson(h.storage, 'account');
    await h.engine.run('manual');
    expect(api.syncCalls[0]).toMatchObject({ progressEpoch: 0 });
  });
});

async function readSnapshotEpoch(storage: ProgressStorage): Promise<number | undefined> {
  const stored = (await storage.readMeta('snapshot')) as {
    snapshot?: { state?: { progressEpoch?: number } };
  } | null;
  return stored?.snapshot?.state?.progressEpoch;
}

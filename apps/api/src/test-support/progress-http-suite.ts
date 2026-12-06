import { randomBytes, randomUUID } from 'node:crypto';
import { localDateOf } from '@cifrai/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProgressConfig } from '../config.js';
import { PASSWORD } from './auth-http-suite.js';

export const PROGRESS_EMAIL_PATTERN = 'f1-08-%@example.invalid';
const newEmail = () => `f1-08-${randomBytes(6).toString('hex')}@example.invalid`;
const RIO = 'America/Rio_Branco';
const DAY = 86_400_000;
const HOST = 'app.test';

let reviewSeq = 1000;

export interface ProgressHarness {
  app: FastifyInstance;
  logs: () => string;
  /** Avanca o relogio do servico de progresso (o das sessoes continua real). */
  clock: { offsetMs: number };
  /** Linhas de PROGRESS_EVENTS do usuario. */
  eventCount: (userId: string) => Promise<number>;
}
export type MakeProgressApp = (opts: { progress: ProgressConfig }) => Promise<ProgressHarness>;

const LOOSE: ProgressConfig = {
  streakBackfillDays: 7,
  guestClaimMaxAgeDays: 30,
  syncPerUserPerMin: 1000,
  syncPerIpPerMin: 1000,
  dailyEventQuota: 500,
  maxGuestClaimsPerUser: 3,
};

interface User {
  id: string;
  email: string;
  bearer: { authorization: string };
  deviceId: string;
}

/** Suite HTTP do sync/progresso: roda com store em memoria (sempre) e com PostgreSQL (RUN_DB_TESTS=1). */
export function defineProgressHttpSuite(name: string, makeApp: MakeProgressApp): void {
  describe(name, () => {
    const apps: FastifyInstance[] = [];
    afterEach(async () => {
      await Promise.all(apps.splice(0).map((a) => a.close()));
    });
    const create = async (limits: ProgressConfig = LOOSE) => {
      const h = await makeApp({ progress: limits });
      apps.push(h.app);
      const now = () => new Date(Date.now() + h.clock.offsetMs);
      const today = () => localDateOf(now().toISOString(), RIO);
      const advanceDays = (n: number) => void (h.clock.offsetMs += n * DAY);

      const register = async (): Promise<User> => {
        const email = newEmail();
        const res = await h.app.inject({
          method: 'POST',
          url: '/v1/auth/register',
          headers: { host: HOST, origin: `https://${HOST}` },
          payload: {
            email,
            password: PASSWORD,
            birthDate: '1990-01-15',
            delivery: 'token',
            timezone: RIO,
          },
        });
        expect(res.statusCode).toBe(201);
        return {
          id: res.json().user.id as string,
          email,
          bearer: { authorization: `Bearer ${res.json().sessionToken as string}` },
          deviceId: randomUUID(),
        };
      };

      let seq = 0;
      const lessonEvent = (
        u: User,
        over: {
          id?: string;
          lessonId?: string;
          at?: Date;
          tz?: string;
          duration?: number;
          deviceId?: string;
          correct?: number;
        } = {},
      ) => ({
        eventId: over.id ?? randomUUID(),
        type: 'lesson.completed',
        schemaVersion: 1,
        payload: {
          lessonId: over.lessonId ?? 'u01.l01',
          exercisesTotal: 5,
          exercisesCorrect: over.correct ?? 4,
          durationSeconds: over.duration ?? 120,
        },
        contentVersion: 'dev',
        deviceId: over.deviceId ?? u.deviceId,
        clientSeq: (seq += 1),
        clientTs: (over.at ?? now()).toISOString(),
        clientTz: over.tz ?? RIO,
      });
      const goalEvent = (u: User, goalXp: number, at: Date = now()) => ({
        eventId: randomUUID(),
        type: 'daily_goal.set',
        schemaVersion: 1,
        payload: { goalXp },
        contentVersion: 'dev',
        deviceId: u.deviceId,
        clientSeq: (seq += 1),
        clientTs: at.toISOString(),
        clientTz: RIO,
      });

      const sync = (
        u: User,
        events: unknown[],
        extra: { sentAt?: Date; guestId?: string; deviceId?: string } = {},
      ) =>
        h.app.inject({
          method: 'POST',
          url: '/v1/sync',
          headers: u.bearer,
          payload: {
            deviceId: extra.deviceId ?? u.deviceId,
            sentAt: (extra.sentAt ?? now()).toISOString(),
            ...(extra.guestId ? { guestClaim: { guestId: extra.guestId } } : {}),
            events,
          } as object,
        });
      const progress = (u: User, query = '') =>
        h.app.inject({ method: 'GET', url: `/v1/progress?tz=${RIO}${query}`, headers: u.bearer });

      return { h, now, today, advanceDays, register, lessonEvent, goalEvent, sync, progress };
    };

    it('exige sessao: sem credencial 401 em /sync e /progress; curriculo e publico', async () => {
      const { h } = await create();
      const post = await h.app.inject({ method: 'POST', url: '/v1/sync', payload: {} });
      expect(post.statusCode).toBe(401);
      expect(post.json()).toEqual({
        error: { code: 'UNAUTHORIZED', message: 'Sessao invalida ou expirada.' },
      });
      const get = await h.app.inject({ method: 'GET', url: '/v1/progress' });
      expect(get.statusCode).toBe(401);
      const bad = await h.app.inject({
        method: 'GET',
        url: '/v1/progress',
        headers: { authorization: 'Bearer token-invalido-token-invalido' },
      });
      expect(bad.statusCode).toBe(401);
      expect((await h.app.inject({ method: 'GET', url: '/v1/curriculum' })).statusCode).toBe(200);
    });

    it('curriculo: XP, exercicios, aposentadas a parte, ETag e 304', async () => {
      const { h } = await create();
      const res = await h.app.inject({ method: 'GET', url: '/v1/curriculum' });
      const body = res.json();
      expect(body.courseId).toBe('c01');
      expect(body.units).toHaveLength(1);
      expect(body.units[0].lessons.map((l: { id: string }) => l.id)).toEqual([
        'u01.l01',
        'u01.l02',
        'u01.l04',
      ]);
      expect(body.units[0].lessons[0]).toMatchObject({ xp: 20, exerciseCount: 5 });
      expect(body.retiredLessons).toEqual([{ id: 'u01.l03', xp: 10, exerciseCount: 3 }]);
      expect(JSON.stringify(body)).not.toMatch(/exercises|correctOptionId/);
      const etag = String(res.headers.etag);
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      const again = await h.app.inject({
        method: 'GET',
        url: '/v1/curriculum',
        headers: { 'if-none-match': etag },
      });
      expect(again.statusCode).toBe(304);
      const weak = await h.app.inject({
        method: 'GET',
        url: '/v1/curriculum',
        headers: { 'if-none-match': `"outro", W/${etag}` },
      });
      expect(weak.statusCode).toBe(304);
      const stale = await h.app.inject({
        method: 'GET',
        url: '/v1/curriculum',
        headers: { 'if-none-match': '"antigo"' },
      });
      expect(stale.statusCode).toBe(200);
    });

    it('licao concluida: XP do catalogo, streak 1, meta e historico; resposta bate com /progress', async () => {
      const { h, register, lessonEvent, sync, progress, today } = await create();
      const u = await register();
      const e = lessonEvent(u);
      const res = await sync(u, [e]);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.results).toEqual([{ eventId: e.eventId, status: 'accepted' }]);
      expect(body.state).toMatchObject({
        xpTotal: 20,
        todayXp: 20,
        dailyGoalXp: 20,
        streak: { current: 1, best: 1, lastDate: today() },
        reviewDueCount: 0,
        rulesVersion: 1,
        stateVersion: 1,
      });
      expect(body.serverTime).toMatch(/Z$/);

      const full = (await progress(u)).json();
      expect(full.state).toEqual(body.state);
      expect(full.today).toBe(today());
      expect(full.lessons).toEqual([
        expect.objectContaining({ lessonId: 'u01.l01', completions: 1, bestScore: 80 }),
      ]);
      expect(full.history).toEqual([
        {
          date: today(),
          xp: 20,
          lessonsCompleted: 1,
          goalXp: 20,
          goalMet: true,
          countsForStreak: true,
        },
      ]);
      expect(full.reviewCards).toEqual([]);
      expect(await h.eventCount(u.id)).toBe(1);
    });

    it('o cliente nao define XP: campos extras no payload ou no evento sao rejeitados', async () => {
      const { register, lessonEvent, sync } = await create();
      const u = await register();
      const withXp = { ...lessonEvent(u), payload: { ...lessonEvent(u).payload, xp: 9999 } };
      const withTop = { ...lessonEvent(u), xp: 9999 };
      const res = await sync(u, [withXp, withTop]);
      expect(res.json().results.map((r: { code: string }) => r.code)).toEqual([
        'INVALID_PAYLOAD',
        'INVALID_PAYLOAD',
      ]);
      expect(res.json().state.xpTotal).toBe(0);
    });

    it('idempotencia: reenviar o mesmo lote 3 vezes nao muda linhas, XP nem versao', async () => {
      const { h, register, lessonEvent, sync } = await create();
      const u = await register();
      const batch = [lessonEvent(u), lessonEvent(u, { lessonId: 'u01.l02' })];
      const first = (await sync(u, batch)).json();
      expect(first.results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'accepted',
      ]);
      for (let i = 0; i < 3; i++) {
        const again = (await sync(u, batch)).json();
        expect(again.results.map((r: { status: string }) => r.status)).toEqual([
          'duplicate',
          'duplicate',
        ]);
        expect(again.state).toEqual(first.state);
      }
      expect(first.state.xpTotal).toBe(50);
      expect(await h.eventCount(u.id)).toBe(2);
    });

    it('conflito de id: payload diferente, outro usuario e repeticao dentro do lote', async () => {
      const { register, lessonEvent, sync } = await create();
      const a = await register();
      const b = await register();
      const e = lessonEvent(a);
      await sync(a, [e]);

      const changed = { ...e, payload: { ...e.payload, exercisesCorrect: 1 } };
      const conflict = (await sync(a, [changed])).json();
      expect(conflict.results[0]).toMatchObject({ status: 'rejected', code: 'EVENT_ID_CONFLICT' });

      const stolen = (await sync(b, [{ ...e, deviceId: b.deviceId }])).json();
      // Id de outra conta e conflito de hash sao indistinguiveis para o cliente (F1-22).
      expect(stolen.results[0]).toEqual({
        eventId: e.eventId,
        status: 'rejected',
        code: 'EVENT_ID_CONFLICT',
      });
      expect(stolen.results[0]).toEqual({ ...conflict.results[0], eventId: e.eventId });
      expect(stolen.state.xpTotal).toBe(0);

      const fresh = lessonEvent(a, { lessonId: 'u01.l02' });
      const inBatch = (
        await sync(a, [
          fresh,
          fresh,
          { ...fresh, payload: { ...fresh.payload, durationSeconds: 99 } },
        ])
      ).json();
      expect(inBatch.results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'duplicate',
        'rejected',
      ]);
    });

    it('aceitacao parcial: cada evento tem seu resultado e os validos passam', async () => {
      const { register, lessonEvent, sync } = await create();
      const u = await register();
      const ok = lessonEvent(u);
      const events = [
        { ...lessonEvent(u), payload: { lessonId: 'nao-e-id' } },
        lessonEvent(u, { lessonId: 'u09.l09' }),
        { ...lessonEvent(u), type: 'tipo.inventado' },
        { ...lessonEvent(u), type: 'review.graded' },
        { ...lessonEvent(u), schemaVersion: 9 },
        lessonEvent(u, { deviceId: randomUUID() }),
        ok,
        lessonEvent(u, { lessonId: 'u01.l03' }),
      ];
      const res = (await sync(u, events)).json();
      expect(res.results.map((r: { status: string; code?: string }) => r.code ?? r.status)).toEqual(
        [
          'INVALID_PAYLOAD',
          'UNKNOWN_CONTENT_REF',
          'UNSUPPORTED_EVENT_TYPE',
          'INVALID_PAYLOAD',
          'UNSUPPORTED_SCHEMA_VERSION',
          'DEVICE_MISMATCH',
          'accepted',
          'accepted',
        ],
      );
      // l01 (20) + l03 aposentada (10): aposentada segue valida com o XP que tinha
      expect(res.state.xpTotal).toBe(30);
    });

    it('fuso invalido do evento cai no fuso do perfil em vez de perder o fato', async () => {
      const { register, lessonEvent, sync } = await create();
      const u = await register();
      const res = (await sync(u, [{ ...lessonEvent(u), clientTz: 'Marte/Olympus' }])).json();
      expect(res.results[0].status).toBe('accepted');
    });

    it('duracao implausivel: aceito como fato, 0 XP, aviso e nao conta no streak', async () => {
      const { register, lessonEvent, sync } = await create();
      const u = await register();
      const res = (await sync(u, [lessonEvent(u, { duration: 2 })])).json();
      expect(res.results[0]).toEqual({
        eventId: expect.any(String),
        status: 'accepted',
        code: 'IMPLAUSIBLE_DURATION',
      });
      expect(res.state).toMatchObject({ xpTotal: 0, todayXp: 0, streak: { current: 0 } });
    });

    it('repeticao no mesmo dia rende 20% e o teto diario de 500 XP limita o dia', async () => {
      const { register, lessonEvent, sync } = await create();
      const u = await register();
      const a = (await sync(u, [lessonEvent(u), lessonEvent(u)])).json();
      expect(a.state.xpTotal).toBe(24);
      const many = Array.from({ length: 12 }, () => lessonEvent(u, { lessonId: 'u01.l04' }));
      const b = (await sync(u, many)).json();
      // 24 + 100 (primeira) + 11 x 20 = 344
      expect(b.state.xpTotal).toBe(344);
      const more = Array.from({ length: 30 }, () => lessonEvent(u, { lessonId: 'u01.l04' }));
      const c = (await sync(u, more)).json();
      expect(c.state.todayXp).toBe(500);
      expect(c.state.xpTotal).toBe(500);
    });

    it('ordem do lote nao importa: mesmo estado com o lote invertido', async () => {
      const { register, lessonEvent, sync, now } = await create();
      const a = await register();
      const b = await register();
      const t = now().getTime();
      const mk = (u: User) =>
        [
          lessonEvent(u, { at: new Date(t - 60_000) }),
          lessonEvent(u, { at: new Date(t - 30_000) }),
          lessonEvent(u, { lessonId: 'u01.l02', at: new Date(t - 10_000) }),
        ] as const;
      const ra = (await sync(a, [...mk(a)])).json();
      const rb = (await sync(b, [...mk(b)].reverse())).json();
      expect(rb.state.xpTotal).toBe(ra.state.xpTotal);
      expect(rb.state.todayXp).toBe(ra.state.todayXp);
    });

    it('meta diaria: vale a partir do dia, GOAL_MET por dia e historico guarda a meta daquele dia', async () => {
      const { register, lessonEvent, goalEvent, sync, progress, today } = await create();
      const u = await register();
      const r1 = (await sync(u, [lessonEvent(u)])).json();
      expect(r1.state.dailyGoalXp).toBe(20);
      const r2 = (await sync(u, [goalEvent(u, 50)])).json();
      expect(r2.state.dailyGoalXp).toBe(50);
      const day = (await progress(u))
        .json()
        .history.find((d: { date: string }) => d.date === today());
      // a meta de hoje passou a 50 e o dia (20 XP) deixou de bater a meta
      expect(day).toMatchObject({ goalXp: 50, goalMet: false, countsForStreak: true });
      const r3 = (await sync(u, [lessonEvent(u, { lessonId: 'u01.l02' })])).json();
      expect(r3.state.todayXp).toBe(50);
      expect(
        (await progress(u)).json().history.find((d: { date: string }) => d.date === today()),
      ).toMatchObject({ goalXp: 50, goalMet: true });
    });

    it('streak: dias consecutivos somam; falta de um dia zera o atual e preserva o melhor', async () => {
      const { register, lessonEvent, sync, progress, advanceDays } = await create();
      const u = await register();
      await sync(u, [lessonEvent(u)]);
      advanceDays(1);
      await sync(u, [lessonEvent(u)]);
      advanceDays(1);
      const third = (await sync(u, [lessonEvent(u)])).json();
      expect(third.state.streak).toMatchObject({ current: 3, best: 3 });
      advanceDays(1); // hoje sem licao ainda nao zera
      expect((await progress(u)).json().state.streak).toMatchObject({ current: 3, best: 3 });
      advanceDays(1); // um dia inteiro sem licao: zera
      expect((await progress(u)).json().state.streak).toMatchObject({ current: 0, best: 3 });
      const back = (await sync(u, [lessonEvent(u)])).json();
      expect(back.state.streak).toMatchObject({ current: 1, best: 3 });
    });

    it('evento tardio (9 dias): conta XP e licao, fica LATE e nao mexe no streak nem na meta', async () => {
      const { h, register, lessonEvent, sync, progress, advanceDays, now } = await create();
      const u = await register();
      await sync(u, [lessonEvent(u)]);
      const earlier = new Date(now().getTime() + 3 * DAY);
      advanceDays(12);
      const res = (await sync(u, [lessonEvent(u, { at: earlier, lessonId: 'u01.l02' })])).json();
      expect(res.results[0].status).toBe('accepted');
      expect(res.state.xpTotal).toBe(50);
      expect(res.state.streak.current).toBe(0);
      expect(res.state.streak.best).toBe(1);
      const full = (await progress(u)).json();
      const late = full.history.find((d: { xp: number }) => d.xp === 30);
      expect(late).toMatchObject({ goalMet: false, countsForStreak: false, lessonsCompleted: 0 });
      expect(full.lessons.map((l: { lessonId: string }) => l.lessonId)).toEqual([
        'u01.l01',
        'u01.l02',
      ]);
      expect(await h.eventCount(u.id)).toBe(2);
    });

    it('relogio errado: futuro vai a +5 min; relogio 3 h adiantado e consistente e corrigido', async () => {
      const { register, lessonEvent, sync, progress, now, today } = await create();
      const u = await register();
      const future = (
        await sync(u, [lessonEvent(u, { at: new Date(now().getTime() + 2 * DAY) })])
      ).json();
      expect(future.results[0].status).toBe('accepted');
      const hist = (await progress(u)).json().history;
      // nada no futuro: o dia registrado e hoje (ou, no maximo, o dia de now + 5 min)
      expect(hist).toHaveLength(1);
      expect(
        hist[0].date <= localDateOf(new Date(now().getTime() + 6 * 60_000).toISOString(), RIO),
      ).toBe(true);

      const v = await register();
      const skew = 3 * 3600_000;
      const clientNow = new Date(now().getTime() + skew);
      const res = (
        await sync(v, [lessonEvent(v, { at: clientNow })], { sentAt: clientNow })
      ).json();
      expect(res.results[0].status).toBe('accepted');
      expect((await progress(v)).json().history[0].date).toBe(today());
    });

    it('convidado: claim leva o progresso; outro usuario recebe GUEST_ALREADY_CLAIMED; retomada e idempotente', async () => {
      const { h, register, lessonEvent, sync, progress, now } = await create();
      const a = await register();
      const b = await register();
      const guestId = randomUUID();
      const t = now().getTime();
      const events = [
        lessonEvent(a, { at: new Date(t - 20 * DAY) }),
        lessonEvent(a, { at: new Date(t - 40 * DAY), lessonId: 'u01.l02' }),
        lessonEvent(a, { at: new Date(t - 60_000), lessonId: 'u01.l02' }),
      ];
      const first = (await sync(a, events, { guestId })).json();
      expect(first.results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'accepted',
        'accepted',
      ]);
      // 20 dias: LATE (XP sim, streak nao); 40 dias: limitado a 30 dias, tambem LATE; hoje: streak 1
      expect(first.state.xpTotal).toBe(20 + 30 + 30);
      expect(first.state.streak.current).toBe(1);
      expect(await h.eventCount(a.id)).toBe(3);

      const resumed = (await sync(a, events, { guestId })).json();
      expect(resumed.results.map((r: { status: string }) => r.status)).toEqual([
        'duplicate',
        'duplicate',
        'duplicate',
      ]);
      expect(resumed.state.xpTotal).toBe(80);

      const other = lessonEvent(b, { at: new Date(t - 60_000) });
      const denied = (await sync(b, [other], { guestId })).json();
      expect(denied.results[0]).toMatchObject({
        status: 'rejected',
        code: 'GUEST_ALREADY_CLAIMED',
      });
      expect(denied.state.xpTotal).toBe(0);
      expect(await h.eventCount(b.id)).toBe(0);
      expect((await progress(a)).json().lessons).toHaveLength(2);
    });

    it('dois aparelhos sincronizando ao mesmo tempo terminam consistentes', async () => {
      const { register, lessonEvent, sync, progress } = await create();
      const u = await register();
      const d2 = randomUUID();
      const results = await Promise.all([
        sync(u, [lessonEvent(u), lessonEvent(u, { lessonId: 'u01.l02' })]),
        sync(u, [lessonEvent(u, { deviceId: d2, lessonId: 'u01.l04' })], { deviceId: d2 }),
        sync(u, [lessonEvent(u, { deviceId: d2, lessonId: 'u01.l01' })], { deviceId: d2 }),
      ]);
      for (const r of results) expect(r.statusCode).toBe(200);
      const state = (await progress(u)).json().state;
      // l01 (20) + l02 (30) + l04 (100) + l01 repetido (4), em qualquer ordem
      expect(state.xpTotal).toBe(154);
      expect(state.stateVersion).toBe(3);
    });

    it('limites do lote: 100 eventos passam, 101 e 0 viram 400; corpo acima de 256 KB vira 413', async () => {
      const { register, lessonEvent, sync, h } = await create();
      const u = await register();
      const hundred = Array.from({ length: 100 }, () => lessonEvent(u, { lessonId: 'u01.l04' }));
      expect((await sync(u, hundred)).statusCode).toBe(200);
      const tooMany = await sync(u, [...hundred, lessonEvent(u)]);
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json().error.code).toBe('VALIDATION_ERROR');
      expect((await sync(u, [])).statusCode).toBe(400);
      const huge = await h.app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: { ...u.bearer, 'content-type': 'application/json' },
        payload: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }),
      });
      expect(huge.statusCode).toBe(413);
      expect(huge.json().error.code).toBe('PAYLOAD_TOO_LARGE');
      const broken = await h.app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: { ...u.bearer, 'content-type': 'application/json' },
        payload: '{"deviceId":',
      });
      expect(broken.statusCode).toBe(400);
      expect(broken.json()).toEqual({
        error: { code: 'BAD_REQUEST', message: 'Requisicao invalida.' },
      });
    });

    it('rate limit: 429 por usuario (sem afetar outro) e por IP', async () => {
      const perUser = await create({ ...LOOSE, syncPerUserPerMin: 2 });
      const a = await perUser.register();
      const b = await perUser.register();
      const ev = () => [perUser.lessonEvent(a)];
      expect((await perUser.sync(a, ev())).statusCode).toBe(200);
      expect((await perUser.sync(a, ev())).statusCode).toBe(200);
      const limited = await perUser.sync(a, ev());
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe('RATE_LIMITED');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await perUser.sync(b, [perUser.lessonEvent(b)])).statusCode).toBe(200);

      const perIp = await create({ ...LOOSE, syncPerIpPerMin: 3 });
      const c = await perIp.register();
      const codes: number[] = [];
      for (let i = 0; i < 4; i++)
        codes.push((await perIp.sync(c, [perIp.lessonEvent(c)])).statusCode);
      expect(codes).toEqual([200, 200, 200, 429]);
    });

    it('CSRF: cookie de sessao com Origin estranha em /sync e 403; Bearer nao precisa de Origin', async () => {
      const { h, register, lessonEvent, sync } = await create();
      const u = await register();
      const reg = await h.app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers: { host: HOST, origin: `https://${HOST}` },
        payload: { email: newEmail(), password: PASSWORD, birthDate: '1990-01-15' },
      });
      const c = reg.cookies.find((x) => x.name === '__Host-cifrai_sid')!;
      const body = {
        deviceId: u.deviceId,
        sentAt: new Date().toISOString(),
        events: [lessonEvent(u)],
      };
      const evil = await h.app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: { host: HOST, origin: 'https://evil.test', cookie: `${c.name}=${c.value}` },
        payload: body,
      });
      expect(evil.statusCode).toBe(403);
      expect(evil.json().error.code).toBe('CSRF_REJECTED');
      const same = await h.app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: { host: HOST, origin: `https://${HOST}`, cookie: `${c.name}=${c.value}` },
        payload: body,
      });
      expect(same.statusCode).toBe(200);
      expect((await sync(u, [lessonEvent(u)])).statusCode).toBe(200);
    });

    it('logs: so contagens e codigos, sem ids de evento, payload, e-mail nem token', async () => {
      const { h, register, lessonEvent, sync } = await create();
      const u = await register();
      const e = lessonEvent(u);
      await sync(u, [e, { ...lessonEvent(u), type: 'x.y' }]);
      const logs = h.logs();
      expect(logs).toContain('"msg":"sync"');
      expect(logs).toMatch(/"accepted":1/);
      expect(logs).toMatch(/UNSUPPORTED_EVENT_TYPE/);
      expect(logs).not.toContain(e.eventId);
      expect(logs).not.toContain('u01.l01');
      expect(logs).not.toContain(u.email);
      expect(logs).not.toContain(u.bearer.authorization.slice(7));
    });

    const answered = (u: User, over: Record<string, unknown> = {}) => ({
      eventId: randomUUID(),
      type: 'exercise.answered',
      schemaVersion: 1,
      payload: { exerciseId: 'u01.l01.e02', correct: true, responseMs: 4200 },
      contentVersion: 'dev',
      deviceId: u.deviceId,
      clientSeq: 1,
      clientTs: new Date().toISOString(),
      clientTz: RIO,
      ...over,
    });

    it('exercise.answered, review.graded e practice.self_reported: aceitos como fato, sem XP, streak, meta nem licao', async () => {
      const { h, register, lessonEvent, sync, progress, today } = await create();
      const u = await register();
      const base = { deviceId: u.deviceId, contentVersion: 'dev', clientTz: RIO };
      const events = [
        answered(u),
        {
          ...base,
          eventId: randomUUID(),
          type: 'review.graded',
          schemaVersion: 1,
          clientSeq: 2,
          clientTs: new Date().toISOString(),
          payload: { cardId: 'chord.em', grade: 4 },
        },
        {
          ...base,
          eventId: randomUUID(),
          type: 'practice.self_reported',
          schemaVersion: 1,
          clientSeq: 3,
          clientTs: new Date().toISOString(),
          payload: { durationSeconds: 1800 },
        },
      ];
      const res = (await sync(u, events)).json();
      expect(res.results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'accepted',
        'accepted',
      ]);
      expect(res.state).toMatchObject({
        xpTotal: 0,
        todayXp: 0,
        dailyGoalXp: 20,
        streak: { current: 0, best: 0, lastDate: null },
      });
      const full = (await progress(u)).json();
      expect(full.history).toEqual([]);
      expect(full.lessons).toEqual([]);
      expect(await h.eventCount(u.id)).toBe(3);

      // reenviar e idempotente e um lesson.completed depois continua dando XP e streak normalmente
      const again = (await sync(u, events)).json();
      expect(again.results.map((r: { status: string }) => r.status)).toEqual([
        'duplicate',
        'duplicate',
        'duplicate',
      ]);
      expect(again.state).toEqual(res.state);
      const lesson = (await sync(u, [lessonEvent(u)])).json();
      expect(lesson.state).toMatchObject({
        xpTotal: 20,
        streak: { current: 1, best: 1, lastDate: today() },
      });
    });

    it('novos tipos: campos extras, valores fora da faixa e licao desconhecida sao rejeitados', async () => {
      const { register, sync } = await create();
      const u = await register();
      const mk = (type: string, payload: unknown, extra: Record<string, unknown> = {}) => ({
        eventId: randomUUID(),
        type,
        schemaVersion: 1,
        payload,
        contentVersion: 'dev',
        deviceId: u.deviceId,
        clientSeq: 1,
        clientTs: new Date().toISOString(),
        clientTz: RIO,
        ...extra,
      });
      const res = (
        await sync(u, [
          answered(u, {
            payload: { exerciseId: 'u01.l01.e02', correct: true, responseMs: 1, xp: 50 },
          }),
          answered(u, { payload: { exerciseId: 'u01.l01', correct: true, responseMs: 1 } }),
          answered(u, { payload: { exerciseId: 'u09.l09.e01', correct: true, responseMs: 1 } }),
          mk('review.graded', { cardId: 'chord.em', grade: 6 }),
          mk('review.graded', { cardId: 'Em Maior', grade: 3 }),
          mk('practice.self_reported', { durationSeconds: 0 }),
          mk('practice.self_reported', { durationSeconds: 20_000 }),
          mk('practice.self_reported', { durationSeconds: 60, xp: 9999 }),
          mk('review.graded', { cardId: 'chord.em', grade: 3 }, { schemaVersion: 2 }),
          mk('review.graded', { cardId: 'em', grade: 3 }),
          mk('review.graded', { cardId: 'chord.zz', grade: 3 }),
        ])
      ).json();
      expect(res.results.map((r: { code: string }) => r.code)).toEqual([
        'INVALID_PAYLOAD',
        'INVALID_PAYLOAD',
        'UNKNOWN_CONTENT_REF',
        'INVALID_PAYLOAD',
        'INVALID_PAYLOAD',
        'INVALID_PAYLOAD',
        'INVALID_PAYLOAD',
        'INVALID_PAYLOAD',
        'UNSUPPORTED_SCHEMA_VERSION',
        'UNKNOWN_CONTENT_REF',
        'UNKNOWN_CONTENT_REF',
      ]);
      expect(res.state.xpTotal).toBe(0);
    });

    it('cota diaria: so eventos novos consomem; estourou, rejeita por evento; o dia UTC seguinte renova', async () => {
      const { h, register, lessonEvent, sync, advanceDays } = await create({
        ...LOOSE,
        dailyEventQuota: 5,
      });
      const u = await register();
      const first = [1, 2, 3, 4].map(() => lessonEvent(u, { lessonId: 'u01.l04' }));
      expect(
        (await sync(u, first)).json().results.map((r: { status: string }) => r.status),
      ).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);

      const second = [1, 2, 3].map(() => lessonEvent(u, { lessonId: 'u01.l04' }));
      // duplicados dos 4 primeiros nao consomem; dos 3 novos so cabe 1
      const res = (await sync(u, [...first, ...second])).json();
      expect(res.results.map((r: { status: string; code?: string }) => r.code ?? r.status)).toEqual(
        [
          'duplicate',
          'duplicate',
          'duplicate',
          'duplicate',
          'accepted',
          'DAILY_QUOTA_EXCEEDED',
          'DAILY_QUOTA_EXCEEDED',
        ],
      );
      expect(res.results[5].status).toBe('rejected');
      expect(await h.eventCount(u.id)).toBe(5);
      const xp = res.state.xpTotal;

      // outro usuario nao e afetado
      const other = await register();
      expect((await sync(other, [lessonEvent(other)])).json().results[0].status).toBe('accepted');

      // rejeitado nao ficou gravado: no dia seguinte o mesmo evento e aceito
      advanceDays(1);
      const retry = (await sync(u, [second[1]!, second[2]!])).json();
      expect(retry.results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'accepted',
      ]);
      expect(retry.state.xpTotal).toBeGreaterThan(xp);
    });

    it('teto de claims por usuario: o terceiro guestId novo e rejeitado, o claim existente segue retomavel', async () => {
      const { h, register, lessonEvent, sync } = await create({
        ...LOOSE,
        maxGuestClaimsPerUser: 2,
      });
      const u = await register();
      const [g1, g2, g3] = [randomUUID(), randomUUID(), randomUUID()];
      const e1 = lessonEvent(u);
      expect((await sync(u, [e1], { guestId: g1 })).json().results[0].status).toBe('accepted');
      expect((await sync(u, [lessonEvent(u)], { guestId: g2 })).json().results[0].status).toBe(
        'accepted',
      );
      const blocked = (await sync(u, [lessonEvent(u)], { guestId: g3 })).json();
      expect(blocked.results[0]).toMatchObject({ status: 'rejected', code: 'GUEST_CLAIM_LIMIT' });
      expect(await h.eventCount(u.id)).toBe(2);
      // retomada de claim ja existente continua idempotente e ainda aceita eventos novos
      expect((await sync(u, [e1], { guestId: g1 })).json().results[0].status).toBe('duplicate');
      expect((await sync(u, [lessonEvent(u)], { guestId: g1 })).json().results[0].status).toBe(
        'accepted',
      );
      // sem claim, o teto nao se aplica
      expect((await sync(u, [lessonEvent(u)])).json().results[0].status).toBe('accepted');
    });

    it('claim antigo nao relaxa os pisos de tempo: so claim novo ou recente aceita fatos de ate 30 dias', async () => {
      const { register, lessonEvent, sync, progress, advanceDays, now } = await create();
      const u = await register();
      const guestId = randomUUID();
      const t0 = now().getTime();
      const day = (ms: number) => localDateOf(new Date(ms).toISOString(), RIO);
      const dates = async () =>
        (await progress(u, '&days=90')).json().history.map((d: { date: string }) => d.date);
      const claim = async (clientMs: number) => {
        const deviceId = randomUUID(); // aparelho novo: sem piso proprio, so o do claim ou o da conta
        const event = lessonEvent(u, { at: new Date(clientMs), deviceId });
        return (await sync(u, [event], { guestId, deviceId })).json().results[0].status;
      };

      expect(await claim(t0 - 20 * DAY)).toBe('accepted');
      expect(await dates()).toEqual([day(t0 - 20 * DAY)]);

      // 10 dias depois o claim segue recente: outro aparelho ainda leva um fato de 20 dias atras
      advanceDays(10);
      expect(await claim(now().getTime() - 20 * DAY)).toBe('accepted');
      expect(await dates()).toContain(day(t0 - 10 * DAY));

      // 31 dias depois do claim: o evento ainda e aceito, mas sob o piso normal de conta (7 dias)
      advanceDays(21);
      const tooOld = now().getTime() - 20 * DAY;
      expect(await claim(tooOld)).toBe('accepted');
      const all = await dates();
      expect(all).toContain(day(now().getTime() - 7 * DAY));
      expect(all).not.toContain(day(tooOld));
    });

    it('o log do servidor distingue id de outra conta; o cliente nao', async () => {
      const { h, register, lessonEvent, sync } = await create();
      const a = await register();
      const b = await register();
      const e = lessonEvent(a);
      await sync(a, [e]);
      const stolen = await sync(b, [{ ...e, deviceId: b.deviceId }]);
      expect(JSON.stringify(stolen.json())).not.toMatch(/OTHER|other|outro/);
      expect(h.logs()).toMatch(/"eventIdOwnedByOther":1/);
      expect(h.logs()).not.toContain(e.eventId);
    });

    const graded = (u: User, cardId: string, grade: number, at: Date, over: object = {}) => ({
      eventId: randomUUID(),
      type: 'review.graded',
      schemaVersion: 1,
      payload: { cardId, grade },
      contentVersion: 'dev',
      deviceId: u.deviceId,
      clientSeq: (reviewSeq += 1),
      clientTs: at.toISOString(),
      clientTz: RIO,
      ...over,
    });

    it('revisao espacada: SM-2 no sync, reviewDueCount no sync e no /progress, GET /v1/review/due', async () => {
      const { h, now, advanceDays, register, sync, progress } = await create();
      const u = await register();
      const due = (query = '') =>
        h.app.inject({ method: 'GET', url: `/v1/review/due${query}`, headers: u.bearer });

      const first = await sync(u, [
        graded(u, 'chord.em', 5, now()),
        graded(u, 'chord.am', 2, now()),
      ]);
      expect(first.json().results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'accepted',
      ]);
      // nada vence agora: ambos vencem em 1 dia
      expect(first.json().state.reviewDueCount).toBe(0);
      expect((await due()).json()).toMatchObject({ cards: [], dueCount: 0 });

      advanceDays(2);
      const p = (await progress(u)).json();
      expect(p.state.reviewDueCount).toBe(2);
      const cards = Object.fromEntries(p.reviewCards.map((c: { cardId: string }) => [c.cardId, c]));
      expect(cards['chord.em']).toMatchObject({ repetitions: 1, intervalDays: 1, easiness: 2.6 });
      expect(cards['chord.am']).toMatchObject({ repetitions: 0, intervalDays: 1, easiness: 2.5 });

      const list = (await due()).json();
      expect(list.dueCount).toBe(2);
      expect(list.cards).toHaveLength(2);
      expect(list.cards[0].dueAt <= list.cards[1].dueAt).toBe(true);
      expect((await due('?limit=1')).json()).toMatchObject({ dueCount: 2 });
      expect((await due('?limit=1')).json().cards).toHaveLength(1);

      // revisar de novo: em sobe para 6 dias e sai da lista; sync devolve a contagem nova
      const again = await sync(u, [graded(u, 'chord.em', 4, now())]);
      expect(again.json().state.reviewDueCount).toBe(1);
      const after = (await due()).json();
      expect(after.cards.map((c: { cardId: string }) => c.cardId)).toEqual(['chord.am']);
    });

    it('revisao: eventos fora de ordem e em lotes diferentes dao o mesmo cartao (replay local)', async () => {
      const { register, sync, progress, now, advanceDays } = await create();
      const a = await register();
      const b = await register();
      // o instante efetivo nunca fica antes da criacao da conta: avanca o relogio para caber 4 dias para tras
      advanceDays(6);
      const base = now().getTime();
      const t = (days: number) => new Date(base + days * DAY);
      const grades = [5, 4, 1, 5, 3];
      const mk = (u: User, i: number, deviceId = u.deviceId) =>
        graded(u, 'chord.g', grades[i]!, t(-4 + i), { clientSeq: i + 1, deviceId });
      expect(
        (
          await sync(
            a,
            grades.map((_, i) => mk(a, i)),
          )
        ).statusCode,
      ).toBe(200);
      // b: ordem embaralhada, um aparelho por lote (o piso de tempo por aparelho nao altera os instantes)
      for (const batch of [[3], [0, 4], [2], [1]]) {
        const deviceId = randomUUID();
        const res = await sync(
          b,
          batch.map((i) => mk(b, i, deviceId)),
          { deviceId },
        );
        expect(res.json().results.every((r: { status: string }) => r.status === 'accepted')).toBe(
          true,
        );
      }
      const ca = (await progress(a)).json().reviewCards;
      const cb = (await progress(b)).json().reviewCards;
      expect(ca).toHaveLength(1);
      expect(cb).toEqual(ca);
    });

    it('revisao: evento atrasado (LATE) conta para o SM-2; cartao fora do catalogo e rejeitado', async () => {
      const { register, sync, progress, advanceDays, now } = await create();
      const u = await register();
      const t0 = now();
      await sync(u, [graded(u, 'chord.d', 5, t0)]);
      const earlier = new Date(t0.getTime() + 3 * DAY);
      advanceDays(12);
      const res = (
        await sync(u, [graded(u, 'chord.d', 4, earlier), graded(u, 'chord.nao-existe', 5, earlier)])
      ).json();
      expect(res.results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'rejected',
      ]);
      expect(res.results[1].code).toBe('UNKNOWN_CONTENT_REF');
      const cards = (await progress(u)).json().reviewCards;
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        cardId: 'chord.d',
        repetitions: 2,
        intervalDays: 6,
        easiness: 2.6,
      });
    });

    it('GET /v1/review/due: exige sessao, limit fora de 1..50 e 400 e usuarios nao se misturam', async () => {
      const { h, now, advanceDays, register, sync } = await create();
      const u = await register();
      const other = await register();
      const get = (user: User | null, query = '') =>
        h.app.inject({
          method: 'GET',
          url: `/v1/review/due${query}`,
          headers: user ? user.bearer : {},
        });
      expect((await get(null)).statusCode).toBe(401);
      expect((await get(u, '?limit=0')).statusCode).toBe(400);
      expect((await get(u, '?limit=51')).statusCode).toBe(400);
      expect((await get(u, '?limit=abc')).statusCode).toBe(400);
      expect((await get(u, '?limit=50')).statusCode).toBe(200);
      expect((await get(u, '?limit=0')).json().error.code).toBe('VALIDATION_ERROR');
      await sync(u, [graded(u, 'chord.c', 5, now())]);
      advanceDays(2);
      expect((await get(u)).json().dueCount).toBe(1);
      expect((await get(other)).json()).toMatchObject({ cards: [], dueCount: 0 });
    });

    it('ProgressQuery invalida: dias fora de 1..90 e fuso desconhecido viram 400', async () => {
      const { h, register, progress } = await create();
      const u = await register();
      expect((await progress(u, '&days=0')).statusCode).toBe(400);
      expect((await progress(u, '&days=91')).statusCode).toBe(400);
      expect((await progress(u, '&days=7')).json().history).toEqual([]);
      const badTz = await h.app.inject({
        method: 'GET',
        url: '/v1/progress?tz=Marte/Olympus',
        headers: u.bearer,
      });
      expect(badTz.statusCode).toBe(400);
    });
  });
}

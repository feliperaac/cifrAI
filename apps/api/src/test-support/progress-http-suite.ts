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
};

interface User {
  id: string;
  email: string;
  bearer: { authorization: string };
  deviceId: string;
}

/** Suite HTTP do sync/progresso: roda com store em memoria (sempre) e com Oracle (RUN_DB_TESTS=1). */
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
          payload: { email, password: PASSWORD, delivery: 'token', timezone: RIO },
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
      expect(etag).toContain(body.contentVersion);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      const again = await h.app.inject({
        method: 'GET',
        url: '/v1/curriculum',
        headers: { 'if-none-match': etag },
      });
      expect(again.statusCode).toBe(304);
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
      expect(stolen.results[0]).toMatchObject({
        status: 'rejected',
        code: 'EVENT_OWNED_BY_OTHER',
      });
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
        { ...lessonEvent(u), type: 'review.graded' },
        { ...lessonEvent(u), type: 'tipo.inventado' },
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
          'UNSUPPORTED_EVENT_TYPE',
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
        payload: { email: newEmail(), password: PASSWORD },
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

import { randomUUID } from 'node:crypto';
import type {
  AdminGetResult,
  AdminLookup,
  AdminActionStore,
  AdminReadStore,
  AuditFilter,
  AuditRow,
  BoResult,
  ReadActor,
  AuthEventRow,
  CursorPage,
  MetricsDayRow,
  ProgressResetRow,
  SyncBatchRow,
  UserDetailRow,
  UserListFilter,
  UserSessionRow,
  AdminSessionRecord,
  AdminStore,
  FailedLoginOutcome,
} from '../admin/types.js';
import { AdminEmailTakenError } from '../admin/types.js';

interface Account extends AdminLookup {
  email: string;
  lastStep: number | null;
}
interface Session {
  id: string;
  adminId: string;
  hash: string;
  idleExpiresAt: number;
  absoluteExpiresAt: number;
  stepupAt: number | null;
  revoked: boolean;
}

const IDLE_MS = 15 * 60_000;
const ABSOLUTE_MS = 8 * 3_600_000;
const STEPUP_MS = 5 * 60_000;

/** Fake com as MESMAS regras de V016 (tempos, anti-replay, auditoria `denied`); a regra real roda na integracao. */
export class MemoryAdminStore implements AdminStore, AdminReadStore, AdminActionStore {
  readonly accounts = new Map<string, Account>();
  readonly sessions = new Map<string, Session>();
  readonly audit: { action: string; result: 'ok' | 'denied'; detail?: string }[] = [];
  readonly users: UserDetailRow[] = [];
  readonly authEventRows: AuthEventRow[] = [];
  readonly metrics: MetricsDayRow[] = [];
  /** Resets de progresso (id crescente), para desfazer. */
  readonly resets: {
    id: number;
    userId: string;
    resetAt: number;
    undoneAt: number | null;
    purgedAt: number | null;
    xpBefore: number;
    eventCount: number;
  }[] = [];
  /** Sessoes do APP do usuario (nao as do admin), para revogar. */
  readonly userSessionsOpen = new Map<string, number>();
  constructor(private readonly clock: () => number) {}

  addAccount(a: Omit<AdminLookup, 'adminId'> & { email: string }): string {
    const adminId = randomUUID();
    this.accounts.set(a.email, { ...a, adminId, lastStep: null });
    return adminId;
  }
  private sessionAlive(adminId: string, sessionId: string) {
    const s = [...this.sessions.values()].find((x) => x.id === sessionId);
    const t = this.clock();
    return (
      !!s && s.adminId === adminId && !s.revoked && s.idleExpiresAt > t && s.absoluteExpiresAt > t
    );
  }
  async getAdmin(adminId: string, sessionId: string): Promise<AdminGetResult> {
    const a = this.byId(adminId);
    if (!a || !this.sessionAlive(adminId, sessionId) || !a.isActivated || a.isDisabled) {
      this.audit.push({ action: 'admin.get', result: 'denied', detail: 'SESSION_INVALID' });
      return { ok: false, code: 'SESSION_INVALID' };
    }
    const s = [...this.sessions.values()].find((x) => x.id === sessionId)!;
    return {
      ok: true,
      adminId,
      email: a.email,
      role: a.role,
      totpSecretEnc: a.totpSecretEnc,
      stepupAt: s.stepupAt === null ? null : new Date(s.stepupAt),
      lastLoginAt: null,
      createdAt: new Date(0),
    };
  }
  async listUsers(f: UserListFilter): Promise<CursorPage<UserDetailRow>> {
    const q = f.q?.toLowerCase();
    const rows = this.users.filter(
      (u) => (!q || u.email.toLowerCase().includes(q)) && (!f.status || u.status === f.status),
    );
    return { items: rows.slice(0, f.limit), nextCursor: null };
  }
  private async audited<T>(
    a: { adminId: string; sessionId: string },
    userId: string,
    scope: string,
    data: T,
  ) {
    if (!this.users.some((u) => u.id === userId)) return null;
    if (!this.sessionAlive(a.adminId, a.sessionId)) {
      this.audit.push({ action: 'admin.read', result: 'denied', detail: 'SESSION_INVALID' });
      return { ok: false as const, code: 'SESSION_INVALID' };
    }
    this.audit.push({ action: 'admin.read', result: 'ok', detail: scope });
    return { ok: true as const, data };
  }
  async userDetail(a: { adminId: string; sessionId: string }, userId: string) {
    const r = await this.audited(
      a,
      userId,
      'user_detail',
      this.users.find((u) => u.id === userId),
    );
    if (r === null || !r.ok) return r;
    return { ok: true as const, user: r.data! };
  }
  private async log<T>(
    a: { adminId: string; sessionId: string },
    userId: string,
    scope: string,
    items: T[],
  ) {
    const r = await this.audited(a, userId, scope, items);
    if (r === null || !r.ok) return r;
    return { ok: true as const, items: r.data, nextCursor: null };
  }
  authEvents(a: { adminId: string; sessionId: string }, userId: string) {
    return this.log(a, userId, 'auth_events', this.authEventRows);
  }
  syncBatches(a: { adminId: string; sessionId: string }, userId: string) {
    return this.log<SyncBatchRow>(a, userId, 'sync_batches', []);
  }
  userSessions(a: { adminId: string; sessionId: string }, userId: string) {
    return this.log<UserSessionRow>(a, userId, 'sessions', []);
  }
  progressResets(a: { adminId: string; sessionId: string }, userId: string) {
    return this.log<ProgressResetRow>(a, userId, 'progress_resets', []);
  }
  async auditList(
    a: ReadActor,
    f: AuditFilter,
  ): Promise<BoResult<{ items: AuditRow[]; nextSeq: number | null }>> {
    if (!this.sessionAlive(a.adminId, a.sessionId)) {
      this.audit.push({ action: 'admin.read', result: 'denied', detail: 'SESSION_INVALID' });
      return { ok: false, code: 'SESSION_INVALID' };
    }
    if (f.limit < 1 || f.limit > 100) {
      this.audit.push({ action: 'admin.read', result: 'denied', detail: 'INVALID_ARGUMENT' });
      return { ok: false, code: 'INVALID_ARGUMENT' };
    }
    const rows = this.audit
      .map((e, i) => ({ e, seq: i + 1 }))
      .filter(
        ({ e, seq }) =>
          (f.beforeSeq === undefined || seq < f.beforeSeq) &&
          (!f.action || e.action === f.action) &&
          (!f.result || e.result === f.result),
      )
      .reverse();
    const page = rows.slice(0, f.limit);
    const items = page.map(({ e, seq }): AuditRow => ({
      chainSeq: seq,
      occurredAt: new Date(this.clock()).toISOString(),
      adminId: a.adminId,
      adminEmail: null,
      action: e.action,
      targetUserId: null,
      result: e.result,
      reason: null,
      requestId: null,
      code: e.result === 'denied' ? (e.detail ?? null) : null,
      scope: null,
    }));
    this.audit.push({ action: 'admin.read', result: 'ok', detail: 'audit_log' });
    const last = page[page.length - 1];
    return { ok: true, items, nextSeq: rows.length > f.limit && last ? last.seq : null };
  }

  /** Mesmas recusas de `int_guard` (V016), na mesma ordem; grava `denied` na auditoria. */
  private guard(
    a: ReadActor,
    action: string,
    reason: string,
    userId: string | null,
  ): string | null {
    const deny = (code: string) => {
      this.audit.push({ action, result: 'denied', detail: code });
      return code;
    };
    if (!this.sessionAlive(a.adminId, a.sessionId)) return deny('SESSION_INVALID');
    const acct = this.byId(a.adminId)!;
    if (acct.role !== 'owner') return deny('FORBIDDEN');
    const s = [...this.sessions.values()].find((x) => x.id === a.sessionId)!;
    if (s.stepupAt === null || s.stepupAt < this.clock() - STEPUP_MS)
      return deny('STEP_UP_REQUIRED');
    if (reason.trim().length < 10 || reason.length > 500) return deny('REASON_INVALID');
    if (userId !== null && !this.users.some((u) => u.id === userId)) return deny('USER_NOT_FOUND');
    return null;
  }
  private ok(action: string, detail?: string) {
    this.audit.push({ action, result: 'ok', ...(detail ? { detail } : {}) });
  }
  private userOf(id: string) {
    return this.users.find((u) => u.id === id)!;
  }
  private revokeOpen(userId: string): number {
    const n = this.userSessionsOpen.get(userId) ?? 0;
    this.userSessionsOpen.set(userId, 0);
    return n;
  }
  async resetProgress(a: ReadActor, userId: string, reason: string) {
    const err = this.guard(a, 'admin.reset_progress', reason, userId);
    if (err) return { ok: false as const, code: err };
    const u = this.userOf(userId);
    const reset = {
      id: this.resets.length + 1,
      userId,
      resetAt: this.clock(),
      undoneAt: null,
      purgedAt: null,
      xpBefore: u.xpTotal,
      eventCount: 3,
    };
    this.resets.push(reset);
    u.xpTotal = 0;
    u.streakCurrent = 0;
    u.progressEpoch += 1;
    this.ok('admin.reset_progress');
    return {
      ok: true as const,
      resetId: reset.id,
      eventCount: reset.eventCount,
      xpBefore: reset.xpBefore,
      progressEpoch: u.progressEpoch,
    };
  }
  async undoProgressReset(a: ReadActor, resetId: string, reason: string) {
    const r = this.resets.find((x) => String(x.id) === resetId);
    let err = this.guard(a, 'admin.undo_progress_reset', reason, r?.userId ?? null);
    if (!err && !r) err = 'RESET_NOT_FOUND';
    if (!err && r) {
      const code = r.undoneAt
        ? 'ALREADY_UNDONE'
        : r.purgedAt
          ? 'RESET_PURGED'
          : r.resetAt < this.clock() - 30 * 86_400_000
            ? 'UNDO_WINDOW_EXPIRED'
            : null;
      if (code) {
        this.audit.push({ action: 'admin.undo_progress_reset', result: 'denied', detail: code });
        err = code;
      }
    } else if (err === 'RESET_NOT_FOUND') {
      this.audit.push({ action: 'admin.undo_progress_reset', result: 'denied', detail: err });
    }
    if (err || !r) return { ok: false as const, code: err ?? 'RESET_NOT_FOUND' };
    const u = this.userOf(r.userId);
    r.undoneAt = this.clock();
    u.xpTotal = r.xpBefore;
    u.progressEpoch += 1;
    this.ok('admin.undo_progress_reset');
    return {
      ok: true as const,
      resetId: r.id,
      restoredEvents: r.eventCount,
      orphanEvents: 0,
      progressEpoch: u.progressEpoch,
      rebuildPending: true,
    };
  }
  async disableUser(a: ReadActor, userId: string, reason: string) {
    let err = this.guard(a, 'admin.disable_user', reason, userId);
    if (!err && this.userOf(userId).disabledAt) {
      err = 'ALREADY_DISABLED';
      this.audit.push({ action: 'admin.disable_user', result: 'denied', detail: err });
    }
    if (err) return { ok: false as const, code: err };
    this.userOf(userId).disabledAt = new Date(this.clock());
    this.userOf(userId).status = 'disabled';
    this.ok('admin.disable_user');
    return { ok: true as const, revoked: this.revokeOpen(userId) };
  }
  async enableUser(a: ReadActor, userId: string, reason: string) {
    let err = this.guard(a, 'admin.enable_user', reason, userId);
    if (!err) {
      const u = this.userOf(userId);
      err = u.deletionScheduledFor ? 'PENDING_DELETION' : !u.disabledAt ? 'NOT_DISABLED' : null;
      if (err) this.audit.push({ action: 'admin.enable_user', result: 'denied', detail: err });
    }
    if (err) return { ok: false as const, code: err };
    const u = this.userOf(userId);
    u.disabledAt = null;
    u.status = 'active';
    this.ok('admin.enable_user');
    return { ok: true as const };
  }
  async revokeSessions(a: ReadActor, userId: string, reason: string) {
    const err = this.guard(a, 'admin.revoke_sessions', reason, userId);
    if (err) return { ok: false as const, code: err };
    this.ok('admin.revoke_sessions');
    return { ok: true as const, revoked: this.revokeOpen(userId) };
  }
  async scheduleDeletion(a: ReadActor, userId: string, reason: string, immediate: boolean) {
    let err = this.guard(a, 'admin.schedule_deletion', reason, userId);
    if (!err && this.userOf(userId).deletionScheduledFor) {
      err = 'ALREADY_SCHEDULED';
      this.audit.push({ action: 'admin.schedule_deletion', result: 'denied', detail: err });
    }
    if (err) return { ok: false as const, code: err };
    const u = this.userOf(userId);
    const when = new Date(this.clock() + (immediate ? 0 : 7 * 86_400_000));
    u.deletionScheduledFor = when;
    u.disabledAt = u.disabledAt ?? new Date(this.clock());
    u.status = 'pending_deletion';
    this.ok('admin.schedule_deletion', immediate ? 'immediate' : 'window');
    return { ok: true as const, scheduledFor: when, revoked: this.revokeOpen(userId) };
  }
  async cancelDeletion(a: ReadActor, userId: string, reason: string) {
    let err = this.guard(a, 'admin.cancel_deletion', reason, userId);
    if (!err && !this.userOf(userId).deletionScheduledFor) {
      err = 'NOT_SCHEDULED';
      this.audit.push({ action: 'admin.cancel_deletion', result: 'denied', detail: err });
    }
    if (err) return { ok: false as const, code: err };
    const u = this.userOf(userId);
    u.deletionScheduledFor = null;
    u.disabledAt = null;
    u.status = 'active';
    this.ok('admin.cancel_deletion');
    return { ok: true as const };
  }
  async metricsDaily(from: string, to: string) {
    return this.metrics.filter((m) => m.day >= from && m.day <= to);
  }
  async lookup(email: string) {
    const a = this.accounts.get(email);
    return a ? { ...a } : null;
  }
  async recordFailedLogin(_id: string | null, outcome: FailedLoginOutcome) {
    this.audit.push({ action: 'admin.login_failed', result: 'denied', detail: outcome });
  }
  private byId(id: string) {
    return [...this.accounts.values()].find((a) => a.adminId === id);
  }
  async acceptTotpStep(adminId: string, step: number) {
    const a = this.byId(adminId);
    const now = Math.floor(this.clock() / 30_000);
    if (!a || step < now - 1 || step > now + 1) return false;
    if (a.lastStep !== null && a.lastStep >= step) return false;
    a.lastStep = step;
    return true;
  }
  async consumeRecoveryCode(adminId: string, hash: string) {
    const a = this.byId(adminId);
    if (!a || !a.recoveryCodeHashes.includes(hash)) return false;
    a.recoveryCodeHashes = a.recoveryCodeHashes.filter((h) => h !== hash);
    this.audit.push({ action: 'admin.recovery_code_used', result: 'ok' });
    return true;
  }
  async createSession(adminId: string, sessionId: string, tokenHash: Buffer) {
    const a = this.byId(adminId);
    if (!a || !a.isActivated || a.isDisabled) {
      this.audit.push({ action: 'admin.login', result: 'denied', detail: 'ADMIN_INACTIVE' });
      return { ok: false as const, code: 'ADMIN_INACTIVE' };
    }
    const t = this.clock();
    this.sessions.set(tokenHash.toString('hex'), {
      id: sessionId,
      adminId,
      hash: tokenHash.toString('hex'),
      idleExpiresAt: t + IDLE_MS,
      absoluteExpiresAt: t + ABSOLUTE_MS,
      stepupAt: null,
      revoked: false,
    });
    this.audit.push({ action: 'admin.login', result: 'ok' });
    return {
      ok: true as const,
      idleExpiresAt: new Date(t + IDLE_MS),
      absoluteExpiresAt: new Date(t + ABSOLUTE_MS),
    };
  }
  async validateSession(tokenHash: Buffer): Promise<AdminSessionRecord | null> {
    const s = this.sessions.get(tokenHash.toString('hex'));
    const t = this.clock();
    const a = s && this.byId(s.adminId);
    if (
      !s ||
      !a ||
      s.revoked ||
      s.idleExpiresAt <= t ||
      s.absoluteExpiresAt <= t ||
      !a.isActivated ||
      a.isDisabled
    ) {
      return null;
    }
    s.idleExpiresAt = Math.min(t + IDLE_MS, s.absoluteExpiresAt);
    return {
      sessionId: s.id,
      adminId: s.adminId,
      role: a.role,
      stepupAt: s.stepupAt === null ? null : new Date(s.stepupAt),
      idleExpiresAt: new Date(s.idleExpiresAt),
      absoluteExpiresAt: new Date(s.absoluteExpiresAt),
    };
  }
  async revokeSession(_adminId: string, sessionId: string) {
    const s = [...this.sessions.values()].find((x) => x.id === sessionId && !x.revoked);
    if (!s) return false;
    s.revoked = true;
    this.audit.push({ action: 'admin.logout', result: 'ok' });
    return true;
  }
  async stepUp(adminId: string, sessionId: string, step: number) {
    const s = [...this.sessions.values()].find((x) => x.id === sessionId);
    const t = this.clock();
    if (
      !s ||
      s.adminId !== adminId ||
      s.revoked ||
      s.idleExpiresAt <= t ||
      s.absoluteExpiresAt <= t
    ) {
      this.audit.push({ action: 'admin.stepup', result: 'denied', detail: 'SESSION_INVALID' });
      return { ok: false as const, code: 'SESSION_INVALID' };
    }
    if (!(await this.acceptTotpStep(adminId, step))) {
      this.audit.push({ action: 'admin.stepup', result: 'denied', detail: 'TOTP_REJECTED' });
      return { ok: false as const, code: 'TOTP_REJECTED' };
    }
    s.stepupAt = t;
    this.audit.push({ action: 'admin.stepup', result: 'ok' });
    return { ok: true as const };
  }
  async createAccount(email: string, passwordHash: string) {
    if (this.accounts.has(email)) throw new AdminEmailTakenError();
    return this.addAccount({
      email,
      passwordHash,
      role: 'owner',
      totpSecretEnc: null,
      recoveryCodeHashes: [],
      isActivated: false,
      isDisabled: false,
    });
  }
  async activateAccount(adminId: string, enc: Buffer, hashes: string[]) {
    const a = this.byId(adminId);
    if (!a || a.isActivated) return false;
    a.totpSecretEnc = enc;
    a.recoveryCodeHashes = hashes;
    a.isActivated = true;
    return true;
  }
  async currentUser() {
    return 'cifrai_backoffice';
  }
  static readonly STEPUP_MS = STEPUP_MS;
}

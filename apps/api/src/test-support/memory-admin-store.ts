import { randomUUID } from 'node:crypto';
import type {
  AdminGetResult,
  AdminLookup,
  AdminReadStore,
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
export class MemoryAdminStore implements AdminStore, AdminReadStore {
  readonly accounts = new Map<string, Account>();
  readonly sessions = new Map<string, Session>();
  readonly audit: { action: string; result: 'ok' | 'denied'; detail?: string }[] = [];
  readonly users: UserDetailRow[] = [];
  readonly authEventRows: AuthEventRow[] = [];
  readonly metrics: MetricsDayRow[] = [];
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

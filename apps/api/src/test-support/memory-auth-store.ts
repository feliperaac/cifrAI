import { AppError } from '../errors.js';
import type { AccountStore } from '../account/types.js';
import type { AuthStore, NewSession, NewUser, SessionRecord, UserRecord } from '../auth/types.js';

/** Fake em memoria do AuthStore, so para testes de unidade e de contrato das rotas. */
export function createMemoryAuthStore() {
  const users = new Map<string, UserRecord>();
  const sessions = new Map<string, SessionRecord & { tokenHash: string }>();
  const deletionMeta = new Map<string, { requestedAt: Date; source: 'self' | 'admin' }>();

  const store: AuthStore = {
    async createUserWithSession(user: NewUser, session: NewSession) {
      if (
        [...users.values()].some(
          (u) =>
            u.email === user.email || (user.googleSub != null && u.googleSub === user.googleSub),
        )
      ) {
        throw new AppError(409, 'EMAIL_TAKEN', 'Este e-mail ja esta cadastrado.');
      }
      users.set(user.id, {
        ...user,
        googleSub: user.googleSub ?? null,
        birthDate: user.birthDate ?? null,
        guardianConsentAt: user.guardianConsentAt ?? null,
        leftHanded: false,
        createdAt: session.createdAt,
        disabledAt: null,
        deletionScheduledFor: null,
      });
      sessions.set(session.id, toSession(session));
    },
    async findUserByEmail(email) {
      return [...users.values()].find((u) => u.email === email) ?? null;
    },
    async findUserByGoogleSub(sub) {
      return [...users.values()].find((u) => u.googleSub === sub) ?? null;
    },
    async createSession(session) {
      sessions.set(session.id, toSession(session));
    },
    async findSessionByTokenHash(hash) {
      const s = [...sessions.values()].find((x) => x.tokenHash === hash.toString('hex'));
      const user = s ? users.get(s.userId) : undefined;
      return s && user ? { session: s, user } : null;
    },
    async touchSession(id, lastSeenAt, expiresAt) {
      const s = sessions.get(id);
      if (s) Object.assign(s, { lastSeenAt, expiresAt });
    },
    async revokeSession(hash, at) {
      const s = [...sessions.values()].find((x) => x.tokenHash === hash.toString('hex'));
      if (s && !s.revokedAt) s.revokedAt = at;
    },
  };
  const account: AccountStore = {
    async scheduleDeletion(userId, now, scheduledFor) {
      const u = users.get(userId);
      if (!u) return null;
      if (u.deletionScheduledFor) {
        return { scheduledFor: u.deletionScheduledFor, alreadyScheduled: true };
      }
      deletionMeta.set(userId, {
        requestedAt: now,
        source: 'self',
      });
      u.disabledAt = u.disabledAt ?? now;
      u.deletionScheduledFor = scheduledFor;
      for (const s of sessions.values()) if (s.userId === userId && !s.revokedAt) s.revokedAt = now;
      return { scheduledFor, alreadyScheduled: false };
    },
    async cancelDeletion(userId, now) {
      const u = users.get(userId);
      if (!u?.deletionScheduledFor) return 'not_pending';
      const meta = deletionMeta.get(userId);
      if (meta?.source !== 'self' || u.deletionScheduledFor.getTime() <= now.getTime()) {
        return 'not_cancellable';
      }
      if (u.disabledAt?.getTime() === meta.requestedAt.getTime()) u.disabledAt = null;
      u.deletionScheduledFor = null;
      deletionMeta.delete(userId);
      return 'cancelled';
    },
    async updateProfile(userId, patch) {
      const u = users.get(userId);
      if (!u || u.deletionScheduledFor) return null;
      if (patch.displayName !== undefined) u.displayName = patch.displayName;
      if (patch.timezone !== undefined) u.timezone = patch.timezone;
      if (patch.locale !== undefined) u.locale = patch.locale;
      if (patch.leftHanded !== undefined) u.leftHanded = patch.leftHanded;
      return u;
    },
    async exportData(userId) {
      return {
        progress: {
          state: null,
          lessons: [],
          reviewCards: [],
          dailyActivity: [],
          devices: [],
          events: [],
          eventsTruncated: false,
        },
        sessions: [...sessions.values()]
          .filter((s) => s.userId === userId)
          .map((s) => ({
            clientKind: 'web' as const,
            createdAt: s.lastSeenAt.toISOString(),
            lastSeenAt: s.lastSeenAt.toISOString(),
            expiresAt: s.expiresAt.toISOString(),
            revokedAt: s.revokedAt?.toISOString() ?? null,
          })),
        authEvents: [],
        syncBatches: [],
      };
    },
  };
  return { store, account, users, sessions };
}

const toSession = (s: NewSession) => ({
  id: s.id,
  userId: s.userId,
  tokenHash: s.tokenHash.toString('hex'),
  lastSeenAt: s.createdAt,
  expiresAt: s.expiresAt,
  absoluteExpiresAt: s.absoluteExpiresAt,
  revokedAt: null,
});

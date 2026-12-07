import { describe, expect, it, vi } from 'vitest';
import { createMemoryActivityLog } from '../test-support/memory-activity-log.js';
import { createSafeActivityLog } from './safe.js';

const event = {
  type: 'login_ok',
  userId: 'u1',
  clientKind: 'web',
  ip: '203.0.113.9',
  userAgent: 'ua-secreto',
} as const;
const batch = {
  userId: 'u1',
  deviceId: 'd1',
  accepted: 1,
  duplicate: 0,
  rejected: 0,
  rejectCodes: {},
  ip: null,
  userAgent: null,
};

describe('createSafeActivityLog', () => {
  it('repassa ao registro quando tudo vai bem', async () => {
    const mem = createMemoryActivityLog();
    const warn = vi.fn();
    const safe = createSafeActivityLog(mem.log, { warn });
    await safe.recordAuthEvent(event);
    await safe.recordSyncBatch(batch);
    expect(mem.authEvents).toHaveLength(1);
    expect(mem.syncBatches).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('engole a falha, registra aviso sem IP nem UA e nao rejeita', async () => {
    const mem = createMemoryActivityLog();
    mem.state.failWith = new Error('banco fora');
    const warn = vi.fn();
    const safe = createSafeActivityLog(mem.log, { warn });
    await expect(safe.recordAuthEvent(event)).resolves.toBeUndefined();
    await expect(safe.recordSyncBatch(batch)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('203.0.113.9');
    expect(logged).not.toContain('ua-secreto');
    expect(warn.mock.calls[0]![1]).toBe('activity.auth_event.failed');
  });
});

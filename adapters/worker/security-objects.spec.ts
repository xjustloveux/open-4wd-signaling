import { DatabaseSync } from 'node:sqlite';
import { ed25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it } from 'vitest';
import {
  PRESENCE_RATE_LIMIT_PER_MIN,
  RATE_LIMIT_WINDOW_MS,
  TIMESTAMP_TOLERANCE_MS,
  TURN_TOKEN_PURPOSE,
} from '../../core/constants';
import { buildRegisterProof, type RegisterProof, type Signature } from '../../core/protocol';
import { makeIdentity } from '../../core/test-support';
import type {
  DurableObjectStorage,
  SqlCursor,
  SqlValue,
  StatefulDurableObjectContext,
} from './env';
import { AdmissionLimiterDurableObject } from './admission-object';
import { createInternalAuthToken, INTERNAL_AUTH_HEADER } from './rate-limit';
import { TokenIssuerDurableObject } from './token-object';

const NOW = 1_700_000_000_000;
const INTERNAL_SECRET = 'internal-hmac-secret';
const TURN_SECRET = 'turn-shared-secret';
const TURN_URLS = 'turn:turn.example.org:3478?transport=udp';

class SqliteCursor<T extends Record<string, unknown>> implements SqlCursor<T> {
  constructor(private readonly rows: T[]) {}

  toArray(): T[] {
    return this.rows;
  }
}

class MemoryStorage implements DurableObjectStorage {
  private readonly db = new DatabaseSync(':memory:');
  alarmTime: number | null = null;
  deleteAllCalls = 0;

  tableNames(): string[] {
    return (
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  }

  readonly sql = {
    exec: <T extends Record<string, unknown>>(
      query: string,
      ...bindings: SqlValue[]
    ): SqlCursor<T> => {
      const statement = this.db.prepare(query);
      const rows =
        statement.columns().length === 0
          ? (statement.run(...bindings), [])
          : statement.all(...bindings);
      return new SqliteCursor(rows as T[]);
    },
  };

  transactionSync<T>(callback: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  setAlarm(scheduledTime: number): Promise<void> {
    this.alarmTime = scheduledTime;
    return Promise.resolve();
  }

  deleteAlarm(): Promise<void> {
    this.alarmTime = null;
    return Promise.resolve();
  }

  deleteAll(): Promise<void> {
    this.deleteAllCalls += 1;
    for (const name of this.tableNames()) this.db.exec(`DROP TABLE "${name}"`);
    return Promise.resolve();
  }
}

class MemoryContext implements StatefulDurableObjectContext {
  readonly storage = new MemoryStorage();
}

async function makeTurnProof(
  seed: number,
  at = NOW,
): Promise<{
  peerId: string;
  proof: RegisterProof;
}> {
  const identity = makeIdentity(seed);
  const proof = await buildRegisterProof(
    identity.peerId,
    TURN_TOKEN_PURPOSE,
    (message) => ed25519.sign(message, identity.privateKey) as Signature,
    at,
  );
  return { peerId: identity.peerId, proof };
}

async function tokenRequest(
  body: {
    peerId: string;
    proof: RegisterProof;
    bucket: string;
  },
  at = NOW,
): Promise<Request> {
  return new Request('https://internal/issue', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [INTERNAL_AUTH_HEADER]: await createInternalAuthToken({
        secret: INTERNAL_SECRET,
        purpose: 'turn-token',
        bucket: body.bucket,
        now: at,
      }),
    },
    body: JSON.stringify(body),
  });
}

describe('AdmissionLimiterDurableObject', () => {
  it('limits one opaque IP bucket across many room scopes and recreation', () => {
    const context = new MemoryContext();
    const first = new AdmissionLimiterDurableObject(
      context,
      {
        INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
      },
      () => NOW,
    );
    expect(first.consume('bucket-a', 2)).toBe(true);
    expect(first.consume('bucket-a', 2)).toBe(true);

    const woken = new AdmissionLimiterDurableObject(
      context,
      {
        INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
      },
      () => NOW,
    );
    expect(woken.consume('bucket-a', 2)).toBe(false);
    expect(woken.consume('bucket-b', 2)).toBe(true);
  });

  it('counts presence buckets against PRESENCE_RATE_LIMIT_PER_MIN and connection buckets against ADMISSION_LIMIT_PER_MIN', () => {
    const limiter = new AdmissionLimiterDurableObject(
      new MemoryContext(),
      {
        INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
        ADMISSION_LIMIT_PER_MIN: '3',
        PRESENCE_RATE_LIMIT_PER_MIN: '1',
      },
      () => NOW,
    );
    expect(limiter.consume('presence:bucket-a')).toBe(true);
    expect(limiter.consume('presence:bucket-a')).toBe(false);
    expect(limiter.consume('bucket-a')).toBe(true);
    expect(limiter.consume('bucket-a')).toBe(true);
    expect(limiter.consume('bucket-a')).toBe(true);
    expect(limiter.consume('bucket-a')).toBe(false);
  });

  it('uses the built-in presence default when PRESENCE_RATE_LIMIT_PER_MIN is absent', () => {
    const limiter = new AdmissionLimiterDurableObject(
      new MemoryContext(),
      { INTERNAL_HMAC_SECRET: INTERNAL_SECRET, ADMISSION_LIMIT_PER_MIN: '1' },
      () => NOW,
    );
    for (let index = 0; index < PRESENCE_RATE_LIMIT_PER_MIN; index += 1)
      expect(limiter.consume('presence:bucket-a')).toBe(true);
    expect(limiter.consume('presence:bucket-a')).toBe(false);
  });

  it('requires a front-worker HMAC token on its fetch boundary', async () => {
    const context = new MemoryContext();
    const limiter = new AdmissionLimiterDurableObject(
      context,
      { INTERNAL_HMAC_SECRET: INTERNAL_SECRET },
      () => NOW,
    );
    const body = JSON.stringify({ bucket: 'bucket-a' });
    const forged = await limiter.fetch(
      new Request('https://internal/consume', {
        method: 'POST',
        headers: { [INTERNAL_AUTH_HEADER]: 'forged' },
        body,
      }),
    );
    expect(forged.status).toBe(403);

    const valid = await limiter.fetch(
      new Request('https://internal/consume', {
        method: 'POST',
        headers: {
          [INTERNAL_AUTH_HEADER]: await createInternalAuthToken({
            secret: INTERNAL_SECRET,
            purpose: 'admission',
            bucket: 'bucket-a',
            now: NOW,
          }),
        },
        body,
      }),
    );
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ allowed: true });
  });

  it('schedules the cleanup alarm once per instance, 1 ms after the first consumed bucket expires', () => {
    let clock = NOW;
    const context = new MemoryContext();
    const limiter = new AdmissionLimiterDurableObject(context, {}, () => clock);

    limiter.consume('bucket-a', 5);
    expect(context.storage.alarmTime).toBe(NOW + RATE_LIMIT_WINDOW_MS + 1);

    clock = NOW + 10;
    limiter.consume('bucket-b', 5);
    expect(context.storage.alarmTime).toBe(NOW + RATE_LIMIT_WINDOW_MS + 1);
  });

  it('reschedules the cleanup while a bucket is unexpired and clears the storage after the last one expires', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const limiter = new AdmissionLimiterDurableObject(context, {}, () => clock);
    limiter.consume('bucket-a', 5);
    clock = NOW + 10;
    limiter.consume('bucket-b', 5);

    clock = NOW + RATE_LIMIT_WINDOW_MS + 1;
    await limiter.alarm();
    expect(context.storage.deleteAllCalls).toBe(0);
    expect(context.storage.tableNames()).toContain('rate_bucket');
    expect(context.storage.alarmTime).toBe(NOW + 10 + RATE_LIMIT_WINDOW_MS + 1);

    clock = NOW + 10 + RATE_LIMIT_WINDOW_MS + 1;
    await limiter.alarm();
    expect(context.storage.deleteAllCalls).toBe(1);
    expect(context.storage.tableNames()).toEqual([]);
    expect(context.storage.alarmTime).toBeNull();
  });

  it('counts buckets and schedules the cleanup alarm again after the storage is cleared', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const limiter = new AdmissionLimiterDurableObject(context, {}, () => clock);
    limiter.consume('bucket-a', 1);
    clock = NOW + RATE_LIMIT_WINDOW_MS + 1;
    await limiter.alarm();

    expect(limiter.consume('bucket-a', 1)).toBe(true);
    expect(limiter.consume('bucket-a', 1)).toBe(false);
    expect(context.storage.alarmTime).toBe(clock + RATE_LIMIT_WINDOW_MS + 1);
  });
});

describe('TokenIssuerDurableObject', () => {
  it('rejects the same TURN proof after issuer recreation', async () => {
    const context = new MemoryContext();
    const env = {
      INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
      TURN_SHARED_SECRET: TURN_SECRET,
      TURN_URLS,
      TURN_RATE_LIMIT_PER_MIN: '10',
    };
    const body = { ...(await makeTurnProof(1)), bucket: 'opaque-ip-bucket' };

    const first = new TokenIssuerDurableObject(context, env, () => NOW);
    const accepted = await first.fetch(await tokenRequest(body));
    expect(accepted.status).toBe(200);

    const woken = new TokenIssuerDurableObject(context, env, () => NOW);
    const replay = await woken.fetch(await tokenRequest(body));
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: 'nonce-replayed' });
  });

  it('rejects a forged internal token before checking the peer proof', async () => {
    const context = new MemoryContext();
    const issuer = new TokenIssuerDurableObject(
      context,
      {
        INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
        TURN_SHARED_SECRET: TURN_SECRET,
        TURN_URLS,
      },
      () => NOW,
    );
    const body = { ...(await makeTurnProof(2)), bucket: 'opaque-ip-bucket' };
    const request = await tokenRequest(body);
    request.headers.set(INTERNAL_AUTH_HEADER, 'v1.1700000000000.forged');

    const response = await issuer.fetch(request);
    expect(response.status).toBe(403);
  });

  it('applies the durable IP and peer rate limit before issuing another token', async () => {
    const context = new MemoryContext();
    const env = {
      INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
      TURN_SHARED_SECRET: TURN_SECRET,
      TURN_URLS,
      TURN_RATE_LIMIT_PER_MIN: '1',
    };
    const issuer = new TokenIssuerDurableObject(context, env, () => NOW);
    const first = { ...(await makeTurnProof(3)), bucket: 'opaque-ip-bucket' };
    const second = { ...(await makeTurnProof(3)), bucket: 'opaque-ip-bucket' };

    expect((await issuer.fetch(await tokenRequest(first))).status).toBe(200);
    const limited = await issuer.fetch(await tokenRequest(second));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate-limited' });
  });

  it('clears the storage once the nonce and both buckets expire, then issues again', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const env = {
      INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
      TURN_SHARED_SECRET: TURN_SECRET,
      TURN_URLS,
    };
    const issuer = new TokenIssuerDurableObject(context, env, () => clock);
    const body = { ...(await makeTurnProof(4)), bucket: 'opaque-ip-bucket' };
    expect((await issuer.fetch(await tokenRequest(body))).status).toBe(200);
    const latest = Math.max(NOW + RATE_LIMIT_WINDOW_MS, NOW + TIMESTAMP_TOLERANCE_MS);
    expect(context.storage.alarmTime).toBe(latest + 1);

    clock = latest;
    await issuer.alarm();
    expect(context.storage.deleteAllCalls).toBe(0);
    expect(context.storage.tableNames()).toContain('turn_nonce');
    expect(context.storage.alarmTime).toBe(latest + 1);

    clock = latest + 1;
    await issuer.alarm();
    expect(context.storage.deleteAllCalls).toBe(1);
    expect(context.storage.tableNames()).toEqual([]);
    expect(context.storage.alarmTime).toBeNull();

    const next = { ...(await makeTurnProof(4, clock)), bucket: 'opaque-ip-bucket' };
    expect((await issuer.fetch(await tokenRequest(next, clock))).status).toBe(200);
    expect(context.storage.tableNames()).toContain('turn_nonce');
    expect(context.storage.alarmTime).toBe(clock + RATE_LIMIT_WINDOW_MS + 1);
  });

  it('keeps the tables and reschedules the cleanup when both buckets expire before a later nonce', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const env = {
      INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
      TURN_SHARED_SECRET: TURN_SECRET,
      TURN_URLS,
    };
    const issuer = new TokenIssuerDurableObject(context, env, () => clock);
    const first = { ...(await makeTurnProof(7)), bucket: 'opaque-ip-bucket' };
    expect((await issuer.fetch(await tokenRequest(first))).status).toBe(200);

    clock = NOW + 50_000;
    const provedAt = clock + TIMESTAMP_TOLERANCE_MS;
    const second = { ...(await makeTurnProof(7, provedAt)), bucket: 'opaque-ip-bucket' };
    expect((await issuer.fetch(await tokenRequest(second, clock))).status).toBe(200);

    clock = NOW + RATE_LIMIT_WINDOW_MS + 1;
    await issuer.alarm();

    expect(context.storage.deleteAllCalls).toBe(0);
    expect(context.storage.tableNames()).toContain('turn_nonce');
    expect(context.storage.alarmTime).toBe(provedAt + TIMESTAMP_TOLERANCE_MS + 1);
  });

  it('keeps the first cleanup alarm of an instance when it issues a later token', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const env = {
      INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
      TURN_SHARED_SECRET: TURN_SECRET,
      TURN_URLS,
    };
    const issuer = new TokenIssuerDurableObject(context, env, () => clock);
    const first = { ...(await makeTurnProof(5)), bucket: 'opaque-ip-bucket-a' };
    expect((await issuer.fetch(await tokenRequest(first))).status).toBe(200);
    expect(context.storage.alarmTime).toBe(NOW + RATE_LIMIT_WINDOW_MS + 1);

    clock = NOW + 10;
    const second = { ...(await makeTurnProof(6, clock)), bucket: 'opaque-ip-bucket-b' };
    expect((await issuer.fetch(await tokenRequest(second, clock))).status).toBe(200);
    expect(context.storage.alarmTime).toBe(NOW + RATE_LIMIT_WINDOW_MS + 1);
  });
});

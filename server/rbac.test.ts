import assert from 'node:assert/strict';
import test from 'node:test';
import type express from 'express';
import {
  createFirebaseAuthMiddleware,
  isTrustedSameOrigin,
  type AuthenticatedRequest,
} from './firebaseAuth.ts';

function mockRes() {
  let statusCode = 200;
  let payload: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: unknown) {
      payload = body;
      return res;
    },
  } as unknown as express.Response;
  return {
    res,
    get status() {
      return statusCode;
    },
    get body() {
      return payload as Record<string, unknown> | null;
    },
  };
}

function mockReq(overrides: Partial<express.Request> = {}): AuthenticatedRequest {
  return {
    method: 'GET',
    headers: {},
    ...overrides,
  } as AuthenticatedRequest;
}

test('Firebase RBAC: requireFirebaseAuth rejects missing Bearer token with 401', async () => {
  const { requireFirebaseAuth } = createFirebaseAuthMiddleware({
    verifyIdToken: async () => {
      throw new Error('should not be called');
    },
    getUserRole: async () => 'user',
  });
  const req = mockReq();
  const r = mockRes();
  let nextCalled = false;

  await requireFirebaseAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 401);
  assert.equal(r.body?.code, 'auth/missing-token');
});

test('Firebase RBAC: requireFirebaseAuth rejects invalid token with 401 and real code', async () => {
  const { requireFirebaseAuth } = createFirebaseAuthMiddleware({
    verifyIdToken: async () => {
      const err = new Error('Firebase ID token has expired.') as Error & { code?: string };
      err.code = 'auth/id-token-expired';
      throw err;
    },
    getUserRole: async () => 'user',
  });
  const req = mockReq({ headers: { authorization: 'Bearer expired.jwt.token' } });
  const r = mockRes();
  let nextCalled = false;

  await requireFirebaseAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 401);
  assert.equal(r.body?.code, 'auth/id-token-expired');
});

test('Firebase RBAC: requireFirebaseAuth attaches { uid, email, role } defaulting to user', async () => {
  const { requireFirebaseAuth } = createFirebaseAuthMiddleware({
    verifyIdToken: async () => ({
      uid: 'player_123',
      email: 'player@example.com',
      email_verified: true,
      name: 'Player One',
    }),
    getUserRole: async () => 'user',
  });
  const req = mockReq({ headers: { authorization: 'Bearer valid-player' } });
  const r = mockRes();
  let nextCalled = false;

  await requireFirebaseAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.user?.uid, 'player_123');
  assert.equal(req.user?.email, 'player@example.com');
  assert.equal(req.user?.role, 'user');
});

test('Firebase RBAC: requireAdmin rejects unauthenticated request with 401', async () => {
  const { requireAdmin } = createFirebaseAuthMiddleware({
    verifyIdToken: async () => {
      throw new Error('no token');
    },
    getUserRole: async () => 'user',
  });
  const req = mockReq({ method: 'GET' });
  const r = mockRes();
  let nextCalled = false;

  await new Promise<void>((resolve) => {
    requireAdmin(req, r.res, () => {
      nextCalled = true;
      resolve();
    });
    setTimeout(resolve, 10);
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 401);
});

test('Firebase RBAC: requireAdmin rejects non-admin user with 403 Forbidden', async () => {
  const { requireAdmin } = createFirebaseAuthMiddleware({
    verifyIdToken: async () => ({
      uid: 'player_123',
      email: 'player@example.com',
      email_verified: true,
    }),
    getUserRole: async () => 'user',
  });
  const req = mockReq({
    method: 'PATCH',
    headers: { authorization: 'Bearer player-jwt' },
  });
  const r = mockRes();
  let nextCalled = false;

  await new Promise<void>((resolve) => {
    requireAdmin(req, r.res, () => {
      nextCalled = true;
      resolve();
    });
    setTimeout(resolve, 10);
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 403);
  assert.equal(r.body?.code, 'auth/admin-required');
});

test('Firebase RBAC: requireAdmin allows Firestore users/{uid} role === admin', async () => {
  const { requireAdmin } = createFirebaseAuthMiddleware({
    verifyIdToken: async () => ({
      uid: 'admin_999',
      email: 'admin@example.com',
      email_verified: true,
      name: 'Owner',
    }),
    getUserRole: async (uid) => (uid === 'admin_999' ? 'admin' : 'user'),
  });
  const req = mockReq({
    method: 'GET',
    headers: { authorization: 'Bearer admin-jwt' },
  });
  const r = mockRes();
  let nextCalled = false;

  await new Promise<void>((resolve) => {
    requireAdmin(req, r.res, () => {
      nextCalled = true;
      resolve();
    });
    setTimeout(resolve, 10);
  });

  assert.equal(nextCalled, true);
  assert.equal(req.user?.uid, 'admin_999');
  assert.equal(req.user?.role, 'admin');
});

test('Origin helper: isTrustedSameOrigin validates forwarded hosts and rejects malformed origins', () => {
  assert.equal(
    isTrustedSameOrigin(
      mockReq({
        headers: {
          'x-forwarded-host': 'ais-dev.example.run.app',
          origin: 'https://ais-dev.example.run.app',
        },
      })
    ),
    true
  );
  assert.equal(
    isTrustedSameOrigin(
      mockReq({
        headers: {
          host: 'localhost:3000',
          origin: 'not-a-valid-url',
        },
      })
    ),
    false
  );
  assert.equal(isTrustedSameOrigin(mockReq({ headers: { host: 'localhost:3000' } })), true);
});

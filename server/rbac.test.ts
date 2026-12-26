import assert from 'node:assert/strict';
import test from 'node:test';
import type express from 'express';
import {
  createRbacMiddleware,
  isTrustedSameOrigin,
  type RbacRequest,
  type VerifiedAuthIdentity,
} from './supabaseAuth.ts';
import type { SafeAdminUser } from './adminAuth.ts';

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

function mockReq(overrides: Partial<express.Request> = {}): RbacRequest {
  return {
    method: 'GET',
    headers: {},
    ...overrides,
  } as RbacRequest;
}

const NORMAL_USER: VerifiedAuthIdentity = {
  uid: 'user_123',
  email: 'player@example.com',
  emailVerified: true,
  displayName: 'Player One',
  photoURL: '',
  isAuthorizedAdmin: false,
};

const ADMIN_SUPABASE_USER: VerifiedAuthIdentity = {
  uid: 'admin_999',
  email: 'shisirtharu16@gmail.com',
  emailVerified: true,
  displayName: 'Admin',
  photoURL: '',
  isAuthorizedAdmin: true,
};

const SESSION_ADMIN: SafeAdminUser = {
  id: 'adm_1',
  email: 'admin@volexmc.net',
  username: 'admin',
  role: 'admin',
  mustChangePassword: false,
};

test('RBAC: requireAuthUser rejects missing token with 401', async () => {
  const { requireAuthUser } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: null, fromCookie: false }),
    verifyAccessToken: async () => null,
  });
  const req = mockReq();
  const r = mockRes();
  let nextCalled = false;

  await requireAuthUser(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 401);
});

test('RBAC: requireAuthUser rejects invalid token with 401', async () => {
  const { requireAuthUser } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: null, fromCookie: false }),
    verifyAccessToken: async () => null,
  });
  const req = mockReq({ headers: { authorization: 'Bearer bad.jwt.token' } });
  const r = mockRes();
  let nextCalled = false;

  await requireAuthUser(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 401);
});

test('RBAC: requireAuthUser attaches verified Supabase user identity', async () => {
  const { requireAuthUser } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: null, fromCookie: false }),
    verifyAccessToken: async (tok) => (tok === 'valid-player' ? NORMAL_USER : null),
  });
  const req = mockReq({ headers: { authorization: 'Bearer valid-player' } });
  const r = mockRes();
  let nextCalled = false;

  await requireAuthUser(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.authUser?.uid, 'user_123');
});

test('RBAC: requireAdminAuth rejects unauthenticated request with 401', async () => {
  const { requireAdminAuth } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: null, fromCookie: false }),
    verifyAccessToken: async () => null,
  });
  const req = mockReq({ method: 'GET' });
  const r = mockRes();
  let nextCalled = false;

  await requireAdminAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 401);
});

test('RBAC: requireAdminAuth rejects normal signed-in USER with 403 Forbidden', async () => {
  const { requireAdminAuth } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: null, fromCookie: false }),
    verifyAccessToken: async () => NORMAL_USER,
  });
  const req = mockReq({
    method: 'PATCH',
    headers: { authorization: 'Bearer player-jwt' },
  });
  const r = mockRes();
  let nextCalled = false;

  await requireAdminAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 403);
});

test('RBAC: requireAdminAuth allows verified Supabase ADMIN token', async () => {
  const { requireAdminAuth } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: null, fromCookie: false }),
    verifyAccessToken: async () => ADMIN_SUPABASE_USER,
  });
  const req = mockReq({
    method: 'GET',
    headers: { authorization: 'Bearer admin-jwt' },
  });
  const r = mockRes();
  let nextCalled = false;

  await requireAdminAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.adminUser?.role, 'admin');
  assert.equal(req.adminUser?.email, 'shisirtharu16@gmail.com');
});

test('RBAC: requireAdminAuth blocks cross-origin cookie mutation with 403', async () => {
  const { requireAdminAuth } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: SESSION_ADMIN, fromCookie: true }),
    verifyAccessToken: async () => null,
  });
  const req = mockReq({
    method: 'POST',
    headers: {
      host: 'play.volex.indevs.in',
      origin: 'https://evil.example.com',
    },
  });
  const r = mockRes();
  let nextCalled = false;

  await requireAdminAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(r.status, 403);
});

test('RBAC: requireAdminAuth allows same-origin cookie mutation', async () => {
  const { requireAdminAuth } = createRbacMiddleware({
    resolveSessionAdmin: () => ({ admin: SESSION_ADMIN, fromCookie: true }),
    verifyAccessToken: async () => null,
  });
  const req = mockReq({
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
    },
  });
  const r = mockRes();
  let nextCalled = false;

  await requireAdminAuth(req, r.res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.adminUser?.id, 'adm_1');
});

test('CSRF helper: isTrustedSameOrigin validates forwarded hosts and rejects malformed origins', () => {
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

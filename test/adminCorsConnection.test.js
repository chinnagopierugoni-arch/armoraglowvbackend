import assert from 'node:assert/strict';
import test from 'node:test';

process.env.FIREBASE_PROJECT_ID ??= 'aromaglowv-d2670';
process.env.FRONTEND_URL ??= 'http://localhost:5173';
process.env.ADMIN_FRONTEND_URL ??= 'http://localhost:5174';
process.env.CORS_ORIGINS ??= 'http://127.0.0.1:5174,http://127.0.0.1:5173';
process.env.NODE_ENV = 'test';

test('allows Admin Panel CORS preflight and routes /api/admin/session through bearer auth', async () => {
  const { default: app } = await import('../app.js');
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const preflight = await fetch(`${baseUrl}/api/admin/session`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5174',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5174');

    const unauthSession = await fetch(`${baseUrl}/api/admin/session`, {
      method: 'GET',
      headers: { Origin: 'http://localhost:5174' },
    });
    assert.equal(unauthSession.status, 401);
    assert.equal(unauthSession.headers.get('access-control-allow-origin'), 'http://localhost:5174');

    const blockedOrigin = await fetch(`${baseUrl}/api/admin/session`, {
      method: 'GET',
      headers: { Origin: 'https://untrusted-origin.example' },
    });
    assert.equal(blockedOrigin.status, 403);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

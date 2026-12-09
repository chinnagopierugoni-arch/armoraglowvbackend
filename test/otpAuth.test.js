import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../middleware/errorHandler.js';
import { OtpAuthService, normalizeAge, normalizeOtpPhone } from '../services/apitxtOtp.js';

test('normalizes Indian and E.164 phone numbers for APITxT', () => {
  assert.deepEqual(normalizeOtpPhone('9876543210'), {
    e164: '+919876543210',
    digits: '919876543210',
    masked: '+91••••••3210',
  });
  assert.equal(normalizeOtpPhone('+91 98765-43210').e164, '+919876543210');
  assert.throws(() => normalizeOtpPhone('12345'), ApiError);
});

test('validates age as integer between 13 and 120', () => {
  assert.equal(normalizeAge('24'), 24);
  assert.throws(() => normalizeAge(10), ApiError);
  assert.throws(() => normalizeAge('abc'), ApiError);
});

test('sends OTP via APITxT with form-urlencoded body and X-App-Id header and verifies exact code', async () => {
  const originalKey = process.env.APITXT_AUTH_KEY;
  const originalAppId = process.env.APITXT_APP_ID;
  process.env.APITXT_AUTH_KEY = 'secret-test-key';
  process.env.APITXT_APP_ID = 'app-whitelist-123';

  const calls = [];
  let currentMs = 1_000_000;
  const service = new OtpAuthService({
    now: () => currentMs,
    otpGenerator: () => '482910',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    },
  });

  try {
    const sent = await service.sendOtp({
      name: 'Riya Sharma',
      age: 26,
      email: 'Riya@Example.com',
      phone: '9876543210',
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://apitxt.com/api/sendOTP');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(calls[0].init.headers['X-App-Id'], 'app-whitelist-123');
    const params = new URLSearchParams(calls[0].init.body);
    assert.equal(params.get('authkey'), 'secret-test-key');
    assert.equal(params.get('mobile'), '919876543210');
    assert.equal(params.get('otp'), '482910');
    assert.equal(params.get('channel'), 'sms');
    assert.equal(sent.devOtp, undefined);

    // Wrong OTP must fail
    assert.throws(
      () => service.verifyOtp({ challengeId: sent.challengeId, phone: '9876543210', otp: '111111' }),
      ApiError,
    );

    // Correct OTP succeeds and returns profile
    const verified = service.verifyOtp({
      challengeId: sent.challengeId,
      phone: '9876543210',
      otp: '482910',
    });
    assert.equal(verified.verified, true);
    assert.deepEqual(verified.profile, {
      name: 'Riya Sharma',
      age: 26,
      email: 'riya@example.com',
      phone: '+919876543210',
      phoneVerified: true,
    });
  } finally {
    if (originalKey === undefined) delete process.env.APITXT_AUTH_KEY;
    else process.env.APITXT_AUTH_KEY = originalKey;
    if (originalAppId === undefined) delete process.env.APITXT_APP_ID;
    else process.env.APITXT_APP_ID = originalAppId;
  }
});

test('supports phone-only /auth/request-otp calls and enforces max 3 OTPs per phone every 10 minutes', async () => {
  const originalKey = process.env.APITXT_AUTH_KEY;
  delete process.env.APITXT_AUTH_KEY;

  let currentMs = 2_000_000;
  const service = new OtpAuthService({
    now: () => currentMs,
    otpGenerator: () => '654321',
  });

  try {
    const first = await service.sendOtp({ phone: '9876543210' });
    assert.equal(first.delivery, 'dev');
    assert.equal(first.devOtp, '654321');

    await service.sendOtp({ phone: '9876543210' });
    await service.sendOtp({ phone: '9876543210' });

    // 4th request within 10 minutes must be rate-limited (429)
    await assert.rejects(
      () => service.sendOtp({ phone: '9876543210' }),
      err => err instanceof ApiError && err.statusCode === 429,
    );

    // After 10 minutes + 1ms, requests are allowed again and expired OTP fails
    currentMs += 10 * 60 * 1000 + 1;
    assert.throws(
      () => service.verifyOtp({ challengeId: first.challengeId, otp: '654321' }),
      ApiError,
    );

    const fourthAfterWindow = await service.sendOtp({ phone: '9876543210' });
    assert.equal(fourthAfterWindow.phone, '+919876543210');
  } finally {
    if (originalKey !== undefined) process.env.APITXT_AUTH_KEY = originalKey;
  }
});

test('Express /auth/request-otp and /auth/verify-otp flow works end-to-end with APITxT', async () => {
  process.env.FIREBASE_PROJECT_ID ??= 'aromaglowv-d2670';
  process.env.FRONTEND_URL ??= 'http://localhost:5173';
  process.env.NODE_ENV = 'test';

  const originalFetch = globalThis.fetch;
  let capturedOtp = '';
  let apitxtCalls = 0;

  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.startsWith('https://apitxt.com/')) {
      apitxtCalls += 1;
      const bodyParams = new URLSearchParams(init?.body ?? '');
      capturedOtp = bodyParams.get('otp') ?? '';
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return originalFetch(url, init);
  };

  const { default: app } = await import('../app.js');
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const healthRes = await originalFetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthAliasRes = await originalFetch(`${baseUrl}/health`);
    assert.equal(healthAliasRes.status, 200);

    const reqRes = await originalFetch(`${baseUrl}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Ananya Rao',
        age: 25,
        email: 'ananya@example.com',
        phone: '9876543210',
      }),
    });
    assert.equal(reqRes.status, 200);
    const reqJson = await reqRes.json();
    assert.equal(reqJson.success, true);
    assert.equal(apitxtCalls, 1);
    assert.match(capturedOtp, /^\d{6}$/);

    const badVerify = await originalFetch(`${baseUrl}/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: reqJson.data.challengeId,
        phone: '9876543210',
        otp: capturedOtp === '000000' ? '111111' : '000000',
      }),
    });
    assert.equal(badVerify.status, 400);

    const goodVerify = await originalFetch(`${baseUrl}/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: reqJson.data.challengeId,
        phone: '9876543210',
        otp: capturedOtp,
      }),
    });
    assert.equal(goodVerify.status, 200);
    const verifyJson = await goodVerify.json();
    assert.equal(verifyJson.success, true);
    assert.equal(verifyJson.data.verified, true);
    assert.equal(verifyJson.data.profile.name, 'Ananya Rao');
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise(resolve => server.close(resolve));
  }
});

test('OtpAuthService persists active challenges and rate history across restarts', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');

  const tempDir = mkdtempSync(join(tmpdir(), 'ag-otp-persist-'));
  const storePath = join(tempDir, 'otp-state.json');
  const originalKey = process.env.APITXT_AUTH_KEY;
  delete process.env.APITXT_AUTH_KEY;

  try {
    let nowMs = 5_000_000;
    const first = new OtpAuthService({
      now: () => nowMs,
      otpGenerator: () => '731942',
      storagePath: storePath,
    });
    const sent = await first.sendOtp({
      name: 'Meera Nair',
      age: 29,
      email: 'meera@example.com',
      phone: '9876543210',
    });
    await first.writer.pendingPromise;

    const restarted = new OtpAuthService({
      now: () => nowMs + 10_000,
      storagePath: storePath,
    });
    const verified = restarted.verifyOtp({
      challengeId: sent.challengeId,
      phone: '9876543210',
      otp: '731942',
    });
    assert.equal(verified.verified, true);
    assert.equal(verified.profile.name, 'Meera Nair');
    await restarted.writer.pendingPromise;
  } finally {
    if (originalKey !== undefined) process.env.APITXT_AUTH_KEY = originalKey;
    rmSync(tempDir, { recursive: true, force: true });
  }
});

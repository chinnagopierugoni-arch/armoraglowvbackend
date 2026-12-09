import assert from 'node:assert/strict';
import test from 'node:test';

process.env.FIREBASE_PROJECT_ID ??= 'aromaglowv-d2670';
process.env.FRONTEND_URL ??= 'http://localhost:5173';
process.env.ADMIN_FRONTEND_URL ??= 'http://localhost:5174';
process.env.NODE_ENV = 'test';

test('realtime sync rejects unauthenticated requests and pushes SSE updates on /auth/sync', async () => {
  const { issueSyncToken, verifySyncBearer } = await import('../services/realtimeSync.js');
  assert.throws(() => verifySyncBearer(''), { statusCode: 401 });
  assert.throws(() => verifySyncBearer('Bearer bad.token'), { statusCode: 401 });

  const token = issueSyncToken({ email: 'syncuser@example.com', phone: '+919876543210' });
  const verified = verifySyncBearer(`Bearer ${token}`);
  assert.equal(verified.email, 'syncuser@example.com');

  const { default: app } = await import('../app.js');
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const unauth = await fetch(`${baseUrl}/auth/sync`);
    assert.equal(unauth.status, 401);

    const controller = new AbortController();
    const streamRes = await fetch(`${baseUrl}/auth/stream`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);

    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    const firstChunk = decoder.decode((await reader.read()).value);
    assert.match(firstChunk, /event: snapshot/);

    const pushRes = await fetch(`${baseUrl}/auth/sync`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clientId: 'phone-a',
        routineCompleted: ['morning:Cleanse'],
        reports: [{ id: 'rep-1', score: 86 }],
        profile: { name: 'Riya Updated', age: 24 },
      }),
    });
    assert.equal(pushRes.status, 200);

    // Second phone sending empty reports must NOT wipe rep-1!
    const phoneBRes = await fetch(`${baseUrl}/auth/sync`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clientId: 'phone-b',
        reports: [],
      }),
    });
    assert.equal(phoneBRes.status, 200);
    const phoneBJson = await phoneBRes.json();
    assert.equal(phoneBJson.data.reports.length, 1);
    assert.equal(phoneBJson.data.reports[0].id, 'rep-1');

    // Profile photo persists until explicitly deleted with null.
    const avatarPush = await fetch(`${baseUrl}/auth/sync`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clientId: 'phone-a',
        profilePhotoBase64: 'AQIDBA==',
      }),
    });
    assert.equal(avatarPush.status, 200);
    assert.equal((await avatarPush.json()).data.profilePhotoBase64, 'AQIDBA==');

    const keepAvatar = await fetch(`${baseUrl}/auth/sync`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clientId: 'phone-b', reports: [] }),
    });
    assert.equal((await keepAvatar.json()).data.profilePhotoBase64, 'AQIDBA==');

    const deleteAvatar = await fetch(`${baseUrl}/auth/sync`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clientId: 'phone-a', profilePhotoBase64: null }),
    });
    assert.equal((await deleteAvatar.json()).data.profilePhotoBase64, null);

    let sseText = '';
    while (!sseText.includes('event: sync')) {
      const chunk = await reader.read();
      sseText += decoder.decode(chunk.value);
    }
    assert.match(sseText, /Riya Updated/);
    assert.match(sseText, /morning:Cleanse/);

    controller.abort();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('RealtimeAccountSyncHub persists and reloads synced account state across restarts', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { RealtimeAccountSyncHub } = await import('../services/realtimeSync.js');

  const tempDir = mkdtempSync(join(tmpdir(), 'ag-sync-persist-'));
  const storePath = join(tempDir, 'sync.json');

  try {
    const hub1 = new RealtimeAccountSyncHub({ storagePath: storePath });
    hub1.updateState('acct-1', {
      profile: { name: 'Karan Mehta', age: 31, email: 'karan@example.com' },
      routineCompleted: ['morning:Cleanse', 'night:Moisturize'],
      reports: [{ id: 'rep-persist', score: 89 }],
    });
    await hub1.writer.pendingPromise;

    const hub2 = new RealtimeAccountSyncHub({ storagePath: storePath });
    const reloaded = hub2.getState('acct-1');
    assert.equal(reloaded.profile?.name, 'Karan Mehta');
    assert.deepEqual(reloaded.routineCompleted, ['morning:Cleanse', 'night:Moisturize']);
    assert.equal(reloaded.reports.length, 1);
    assert.equal(reloaded.reports[0].id, 'rep-persist');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

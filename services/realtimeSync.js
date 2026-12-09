import 'dotenv/config';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../middleware/errorHandler.js';
import { AtomicJsonWriter, readJsonSync } from '../utils/fileStore.js';

const runtimeFallbackSecret = randomBytes(32).toString('hex');
const SYNC_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const isNodeTest = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
const DEFAULT_SYNC_STORE_PATH = isNodeTest
  ? null
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.data/realtime-sync.json');

function syncSecret() {
  const configured = process.env.OTP_SESSION_SECRET?.trim() || process.env.APITXT_AUTH_KEY?.trim();
  const base = configured || runtimeFallbackSecret;
  return createHash('sha256').update(`aromaglow-realtime-sync-v1:${base}`).digest();
}

export function accountKeyFor({ email, phone }) {
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
  const seed = cleanEmail || cleanPhone;
  if (!seed) return null;
  return createHash('sha256').update(seed).digest('hex');
}

export function issueSyncToken(profile) {
  const key = accountKeyFor(profile);
  if (!key) return null;
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({
      sub: key,
      email: profile.email ?? '',
      phone: profile.phone ?? '',
      iat: now,
      exp: now + SYNC_TOKEN_TTL_MS,
    }),
    'utf8',
  ).toString('base64url');
  const sig = createHmac('sha256', syncSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySyncBearer(authHeader) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    throw new ApiError(401, 'Authorization header must use Bearer token.');
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ApiError(401, 'Invalid sync session token.');
  }
  const [payloadB64, sigB64] = parts;
  const expectedSig = createHmac('sha256', syncSecret()).update(payloadB64).digest();
  let providedSig;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    throw new ApiError(401, 'Invalid sync session token.');
  }
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    throw new ApiError(401, 'Invalid sync session token.');
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new ApiError(401, 'Invalid sync session token.');
  }
  if (!claims || typeof claims.sub !== 'string' || !claims.exp || claims.exp <= Date.now()) {
    throw new ApiError(401, 'Your sync session expired. Verify OTP again.');
  }
  return {
    accountKey: claims.sub,
    email: typeof claims.email === 'string' ? claims.email : '',
    phone: typeof claims.phone === 'string' ? claims.phone : '',
  };
}

function mergeById(existing = [], incoming = [], deletedIds = [], limit = 30) {
  const deleted = new Set(Array.isArray(deletedIds) ? deletedIds.filter(id => typeof id === 'string') : []);
  const byId = new Map();
  for (const item of existing) {
    if (item && typeof item === 'object' && typeof item.id === 'string' && !deleted.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  for (const item of incoming) {
    if (item && typeof item === 'object' && typeof item.id === 'string' && !deleted.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()].slice(0, limit);
}

export class RealtimeAccountSyncHub {
  constructor({ storagePath = DEFAULT_SYNC_STORE_PATH } = {}) {
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(200);
    this.accounts = new Map();
    this.writer = new AtomicJsonWriter(storagePath);
    this._hydrate();
  }

  _hydrate() {
    const saved = readJsonSync(this.writer.filePath);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [key, state] of Object.entries(saved)) {
      if (typeof key === 'string' && state && typeof state === 'object') {
        this.accounts.set(key, { ...this.emptyState(), ...state });
      }
    }
  }

  _persist() {
    return this.writer.schedule(() => Object.fromEntries(this.accounts.entries()));
  }

  emptyState() {
    return {
      updatedAtMs: 0,
      profile: null,
      quiz: null,
      routineCompleted: [],
      reports: [],
      addresses: [],
      orders: [],
      progressEntries: [],
      profilePhotoBase64: null,
    };
  }

  getState(accountKey) {
    return this.accounts.get(accountKey) ?? this.emptyState();
  }

  seedState(accountKey, remoteData) {
    if (!remoteData || typeof remoteData !== 'object') return this.getState(accountKey);
    const prev = this.getState(accountKey);
    if ((remoteData.updatedAtMs ?? 0) <= prev.updatedAtMs) return prev;
    const seeded = {
      updatedAtMs: Number(remoteData.updatedAtMs) || Date.now(),
      profile: remoteData.profile ?? prev.profile,
      quiz: remoteData.quiz ?? prev.quiz,
      routineCompleted: Array.isArray(remoteData.routineCompleted)
        ? remoteData.routineCompleted
        : prev.routineCompleted,
      reports: Array.isArray(remoteData.reports) ? remoteData.reports : prev.reports,
      addresses: Array.isArray(remoteData.addresses) ? remoteData.addresses : prev.addresses,
      orders: Array.isArray(remoteData.orders) ? remoteData.orders : prev.orders,
      progressEntries: Array.isArray(remoteData.progressEntries)
        ? remoteData.progressEntries
        : prev.progressEntries,
      profilePhotoBase64: remoteData.profilePhotoBase64 === null
        ? null
        : (typeof remoteData.profilePhotoBase64 === 'string'
            ? remoteData.profilePhotoBase64
            : prev.profilePhotoBase64),
    };
    this.accounts.set(accountKey, seeded);
    this._persist();
    return seeded;
  }

  updateState(accountKey, patch, { clientId = '' } = {}) {
    const prev = this.getState(accountKey);
    const routineUnion = Array.isArray(patch.routineCompleted)
      ? [...new Set([
          ...(patch.replaceRoutine ? [] : prev.routineCompleted),
          ...patch.routineCompleted.filter(v => typeof v === 'string'),
        ])].slice(0, 60)
      : prev.routineCompleted;

    const nextProgress = Array.isArray(patch.progressEntries) && patch.progressEntries.length
      ? [...new Map(
          [...patch.progressEntries, ...prev.progressEntries]
            .filter(e => e && typeof e.dateIso === 'string' && typeof e.note === 'string')
            .map(e => [`${e.dateIso}:${e.note}`, e]),
        ).values()].slice(0, 50)
      : prev.progressEntries;

    const next = {
      updatedAtMs: Date.now(),
      profile: patch.profile ? { ...(prev.profile ?? {}), ...patch.profile } : prev.profile,
      quiz: patch.quiz ? { ...(prev.quiz ?? {}), ...patch.quiz } : prev.quiz,
      routineCompleted: routineUnion,
      reports: Array.isArray(patch.reports) || Array.isArray(patch.deletedReportIds)
        ? mergeById(prev.reports, patch.reports ?? [], patch.deletedReportIds ?? [], 30)
        : prev.reports,
      addresses: Array.isArray(patch.addresses) || Array.isArray(patch.deletedAddressIds)
        ? mergeById(prev.addresses, patch.addresses ?? [], patch.deletedAddressIds ?? [], 20)
        : prev.addresses,
      orders: Array.isArray(patch.orders)
        ? mergeById(prev.orders, patch.orders, [], 50)
        : prev.orders,
      progressEntries: nextProgress,
      profilePhotoBase64: patch.profilePhotoBase64 === null
        ? null
        : (typeof patch.profilePhotoBase64 === 'string' &&
            patch.profilePhotoBase64.length > 0 &&
            patch.profilePhotoBase64.length <= 180000
            ? patch.profilePhotoBase64
            : prev.profilePhotoBase64),
    };
    this.accounts.set(accountKey, next);
    this._persist();
    this.emitter.emit(`account:${accountKey}`, { ...next, sourceClientId: clientId });
    return next;
  }

  subscribe(accountKey, listener) {
    const channel = `account:${accountKey}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }
}

export const defaultSyncHub = new RealtimeAccountSyncHub();

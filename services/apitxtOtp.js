import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../middleware/errorHandler.js';
import { AtomicJsonWriter, readJsonSync } from '../utils/fileStore.js';
import { normalizeEmail, normalizeText } from '../utils/validation.js';

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_OTPS_PER_PHONE_WINDOW = 3;
const MAX_VERIFY_ATTEMPTS = 5;
const DEFAULT_APITXT_URL = 'https://apitxt.com/api/sendOTP';
const isNodeTest = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
const DEFAULT_OTP_STORE_PATH = isNodeTest
  ? null
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.data/otp-state.json');

/**
 * Normalizes a phone number into E.164 (`+...`) and APITxT digits (`91...` or international digits).
 */
export function normalizeOtpPhone(value) {
  const raw = normalizeText(value, 'Phone number', { required: true, maxLength: 30 });
  const compact = raw.replace(/[\s().-]/g, '');
  let e164;

  if (/^[6-9]\d{9}$/.test(compact)) {
    e164 = `+91${compact}`;
  } else if (/^91[6-9]\d{9}$/.test(compact)) {
    e164 = `+${compact}`;
  } else if (/^\+[1-9]\d{7,14}$/.test(compact)) {
    e164 = compact;
  } else {
    throw new ApiError(400, 'Enter a valid 10-digit Indian mobile number or international number with country code.');
  }

  return {
    e164,
    digits: e164.slice(1),
    masked: maskPhone(e164),
  };
}

export function maskPhone(e164) {
  if (e164.length <= 4) return e164;
  return `${e164.slice(0, 3)}${'•'.repeat(Math.max(2, e164.length - 7))}${e164.slice(-4)}`;
}

export function normalizeAge(value) {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isInteger(parsed) || parsed < 13 || parsed > 120) {
    throw new ApiError(400, 'Age must be a whole number between 13 and 120.');
  }
  return parsed;
}

function hashOtp(salt, otp) {
  return createHash('sha256').update(`${salt}:${otp}`).digest();
}

export class OtpAuthService {
  constructor({
    fetchImpl = (...args) => globalThis.fetch(...args),
    now = () => Date.now(),
    otpGenerator = () => String(randomInt(100000, 1000000)),
    storagePath = DEFAULT_OTP_STORE_PATH,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.otpGenerator = otpGenerator;
    this.challenges = new Map();
    this.sendHistory = new Map();
    this.writer = new AtomicJsonWriter(storagePath);
    this._hydrate();
  }

  _hydrate() {
    const saved = readJsonSync(this.writer.filePath);
    if (!saved || typeof saved !== 'object') return;
    const currentTime = this.now();
    if (saved.challenges && typeof saved.challenges === 'object') {
      for (const [id, entry] of Object.entries(saved.challenges)) {
        if (entry && entry.expiresAt > currentTime && typeof entry.otpHashHex === 'string') {
          this.challenges.set(id, {
            ...entry,
            otpHash: Buffer.from(entry.otpHashHex, 'hex'),
          });
        }
      }
    }
    if (saved.sendHistory && typeof saved.sendHistory === 'object') {
      const cutoff = currentTime - OTP_RATE_WINDOW_MS;
      for (const [phone, timestamps] of Object.entries(saved.sendHistory)) {
        if (Array.isArray(timestamps)) {
          const recent = timestamps.filter(ts => typeof ts === 'number' && ts > cutoff);
          if (recent.length) this.sendHistory.set(phone, recent);
        }
      }
    }
  }

  _persist() {
    return this.writer.schedule(() => ({
      challenges: Object.fromEntries(
        [...this.challenges.entries()].map(([id, entry]) => [
          id,
          {
            challengeId: entry.challengeId,
            name: entry.name,
            age: entry.age,
            email: entry.email,
            phone: entry.phone,
            salt: entry.salt,
            otpHashHex: Buffer.from(entry.otpHash).toString('hex'),
            attempts: entry.attempts,
            expiresAt: entry.expiresAt,
          },
        ]),
      ),
      sendHistory: Object.fromEntries(this.sendHistory.entries()),
    }));
  }

  _pruneExpired(currentTime) {
    for (const [id, entry] of this.challenges.entries()) {
      if (entry.expiresAt <= currentTime) {
        this.challenges.delete(id);
      }
    }
    const cutoff = currentTime - OTP_RATE_WINDOW_MS;
    for (const [phone, timestamps] of this.sendHistory.entries()) {
      const recent = timestamps.filter(ts => ts > cutoff && ts <= currentTime);
      if (recent.length) {
        this.sendHistory.set(phone, recent);
      } else {
        this.sendHistory.delete(phone);
      }
    }
  }

  async _dispatchViaApiTxt(digits, otp) {
    const authKey = process.env.APITXT_AUTH_KEY?.trim();
    const appId = process.env.APITXT_APP_ID?.trim();
    const channel = process.env.APITXT_CHANNEL?.trim() || 'sms';
    const endpoint = process.env.APITXT_SEND_OTP_URL?.trim() || DEFAULT_APITXT_URL;

    if (!authKey) {
      if (process.env.NODE_ENV === 'production') {
        throw new ApiError(503, 'SMS OTP delivery is not configured on the server.', { expose: true });
      }
      return { delivery: 'dev', devOtp: otp };
    }

    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (appId) {
      headers['X-App-Id'] = appId;
    }

    const body = new URLSearchParams({
      authkey: authKey,
      mobile: digits,
      otp,
      channel,
    });

    let response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ApiError(502, 'Could not reach the SMS OTP gateway.', { expose: true });
    }

    const text = await response.text().catch(() => '');
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok || (parsed && parsed.success === false) || parsed?.type === 'error') {
      const gatewayMessage = parsed?.message || parsed?.error || `APITxT rejected OTP request (${response.status}).`;
      throw new ApiError(502, gatewayMessage, { expose: true });
    }

    return { delivery: channel };
  }

  async sendOtp(payload) {
    const currentTime = this.now();
    this._pruneExpired(currentTime);

    const rawName = payload?.name ?? payload?.fullName;
    const name = rawName !== undefined && rawName !== null && String(rawName).trim() !== ''
      ? normalizeText(rawName, 'Full name', { required: true, maxLength: 120 })
      : '';
    const age = payload?.age !== undefined && payload?.age !== null && String(payload.age).trim() !== ''
      ? normalizeAge(payload.age)
      : null;
    const rawEmail = payload?.email;
    const email = rawEmail !== undefined && rawEmail !== null && String(rawEmail).trim() !== ''
      ? normalizeEmail(rawEmail)
      : '';
    const phone = normalizeOtpPhone(payload?.phone ?? payload?.phoneNumber ?? payload?.mobile);

    const recentSends = this.sendHistory.get(phone.e164) ?? [];
    if (recentSends.length >= MAX_OTPS_PER_PHONE_WINDOW) {
      const oldestInWindow = recentSends[0];
      const waitMinutes = Math.max(1, Math.ceil((oldestInWindow + OTP_RATE_WINDOW_MS - currentTime) / 60_000));
      throw new ApiError(
        429,
        `Too many OTP requests for this phone number. Try again in ${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}.`,
      );
    }

    const otp = this.otpGenerator();
    const salt = randomBytes(16).toString('hex');
    const challengeId = randomUUID();

    const dispatchResult = await this._dispatchViaApiTxt(phone.digits, otp);

    this.challenges.set(challengeId, {
      challengeId,
      name,
      age,
      email,
      phone: phone.e164,
      salt,
      otpHash: hashOtp(salt, otp),
      attempts: 0,
      expiresAt: currentTime + OTP_TTL_MS,
    });
    this.sendHistory.set(phone.e164, [...recentSends, currentTime]);
    this._persist();

    return {
      challengeId,
      phone: phone.e164,
      maskedPhone: phone.masked,
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
      delivery: dispatchResult.delivery,
      ...(dispatchResult.devOtp ? { devOtp: dispatchResult.devOtp } : {}),
    };
  }

  verifyOtp(payload) {
    const currentTime = this.now();
    this._pruneExpired(currentTime);

    const challengeId = typeof payload?.challengeId === 'string' ? payload.challengeId.trim() : '';
    const otpInput = typeof payload?.otp === 'string' || typeof payload?.otp === 'number'
      ? String(payload.otp).trim()
      : '';

    if (!challengeId || !/^\d{4,8}$/.test(otpInput)) {
      throw new ApiError(400, 'Enter a valid numeric OTP code.');
    }

    const challenge = this.challenges.get(challengeId);
    if (!challenge || challenge.expiresAt <= currentTime) {
      if (this.challenges.delete(challengeId)) this._persist();
      throw new ApiError(400, 'Your OTP has expired. Please request a new code.');
    }

    if (payload?.phone) {
      const normalized = normalizeOtpPhone(payload.phone);
      if (normalized.e164 !== challenge.phone) {
        throw new ApiError(400, 'Phone number does not match this verification request.');
      }
    }

    if (challenge.attempts >= MAX_VERIFY_ATTEMPTS) {
      this.challenges.delete(challengeId);
      this._persist();
      throw new ApiError(429, 'Too many incorrect OTP attempts. Please request a new code.');
    }

    const actual = hashOtp(challenge.salt, otpInput);
    const matches = actual.length === challenge.otpHash.length &&
      timingSafeEqual(actual, challenge.otpHash);

    if (!matches) {
      challenge.attempts += 1;
      const remaining = MAX_VERIFY_ATTEMPTS - challenge.attempts;
      if (remaining <= 0) {
        this.challenges.delete(challengeId);
        this._persist();
        throw new ApiError(429, 'Too many incorrect OTP attempts. Please request a new code.');
      }
      this._persist();
      throw new ApiError(400, `Incorrect OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} left.`);
    }

    this.challenges.delete(challengeId);
    this._persist();

    return {
      verified: true,
      profile: {
        name: challenge.name,
        age: challenge.age,
        email: challenge.email,
        phone: challenge.phone,
        phoneVerified: true,
      },
    };
  }
}

export const defaultOtpAuthService = new OtpAuthService();

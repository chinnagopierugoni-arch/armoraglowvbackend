import { createHash } from 'node:crypto';
import { ApiError } from '../middleware/errorHandler.js';

const headerName = 'x-vercel-oidc-token';
const maxEntries = 32;
const refreshMarginMs = 30_000;
const jwtPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const bearerPattern = /^[A-Za-z0-9._~+/-]+=*$/;
export const isCloudRunAudience = value => typeof value === 'string' &&
  /^https:\/\/(?:[a-z0-9-]+\.)+run\.app$/.test(value);
export const isCompactJwt = value => typeof value === 'string' && value.length <= 8192 &&
  value === value.trim() && jwtPattern.test(value);

export function inferenceAuthError(code) {
  const error = new ApiError(503, 'AI analysis is temporarily unavailable. Try again later.', { expose: true });
  error.code = code;
  return error;
}

export function readVercelOidcToken(request) {
  const headers = request.rawHeaders ?? [];
  let count = 0;
  for (let index = 0; index < headers.length; index += 2) {
    if (headers[index].toLowerCase() === headerName) count++;
  }
  if (count === 0) throw inferenceAuthError('VERCEL_OIDC_MISSING');
  const token = request.get(headerName);
  if (count !== 1 || !isCompactJwt(token)) {
    throw inferenceAuthError('VERCEL_OIDC_INVALID');
  }
  return token;
}

function readClaims(token) {
  try {
    if (isCompactJwt(token)) {
      return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    }
  } catch {
    // Malformed credentials get a sanitized error at the call site.
  }
}

function expiresAt(claims) {
  return Number.isSafeInteger(claims?.exp) && claims.exp > 0 ? claims.exp * 1000 : 0;
}

function federationConfig(env) {
  const project = env.GCP_PROJECT_NUMBER?.trim();
  const pool = env.GCP_WORKLOAD_IDENTITY_POOL_ID?.trim();
  const provider = env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID?.trim();
  const account = env.GCP_SERVICE_ACCOUNT_EMAIL?.trim();
  const validId = value => /^[a-z0-9-]{4,32}$/.test(value ?? '');
  if (!/^\d+$/.test(project ?? '') || !validId(pool) || !validId(provider) ||
      !/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(account ?? '')) {
    throw inferenceAuthError('GCP_FEDERATION_CONFIG_INVALID');
  }
  return {
    provider: `//iam.googleapis.com/projects/${project}/locations/global/workloadIdentityPools/${pool}/providers/${provider}`,
    account,
  };
}

async function postJson(fetch, url, payload, signal, stage, accessToken) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw inferenceAuthError(`${stage}_${[401, 403].includes(response.status) ? 'DENIED' : 'UPSTREAM_ERROR'}`);
    }
    try { return await response.json(); }
    catch (error) {
      if (signal.aborted || error?.name === 'TimeoutError') throw error;
      throw inferenceAuthError(`${stage}_INVALID_RESPONSE`);
    }
  } catch (error) {
    if (error instanceof ApiError && error.code?.startsWith(stage + '_')) throw error;
    throw inferenceAuthError(`${stage}_${signal.aborted || error?.name === 'TimeoutError' ? 'TIMEOUT' : 'UNAVAILABLE'}`);
  }
}

export function createGoogleIdTokenProvider({
  fetch = (...args) => globalThis.fetch(...args), now = Date.now, env = process.env,
} = {}) {
  const cache = new Map();
  const refreshing = new Map();

  return async function googleIdToken(sourceToken, audience) {
    if (env.VERCEL_ENV !== 'production') throw inferenceAuthError('VERCEL_ENV_NOT_PRODUCTION');
    if (!isCloudRunAudience(audience)) {
      throw inferenceAuthError('CLOUD_RUN_AUDIENCE_INVALID');
    }
    const config = federationConfig(env);
    const sourceExpiry = expiresAt(readClaims(sourceToken));
    if (!sourceExpiry) throw inferenceAuthError('VERCEL_OIDC_INVALID');
    // Unverified source claims only reject inputs. Google STS authorizes every cache miss.
    if (sourceExpiry <= now()) throw inferenceAuthError('VERCEL_OIDC_EXPIRED');
    const key = createHash('sha256')
      .update(JSON.stringify([sourceToken, config.account, config.provider, audience])).digest('hex');
    for (const [entryKey, entry] of cache) {
      if (entry.expiry - refreshMarginMs <= now()) cache.delete(entryKey);
    }
    const cached = cache.get(key);
    if (cached) return cached.token;
    if (refreshing.has(key)) return refreshing.get(key);
    if (refreshing.size >= maxEntries) throw inferenceAuthError('GCP_FEDERATION_BUSY');

    const refresh = (async () => {
      const signal = AbortSignal.timeout(5000);
      const sts = await postJson(fetch, 'https://sts.googleapis.com/v1/token', {
        grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
        audience: config.provider,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
        subjectToken: sourceToken,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
      }, signal, 'GCP_STS');
      if (typeof sts?.access_token !== 'string' || sts.access_token.length > 8192 ||
          sts.access_token !== sts.access_token.trim() || !bearerPattern.test(sts.access_token) ||
          typeof sts.token_type !== 'string' ||
          sts.token_type.toLowerCase() !== 'bearer') {
        throw inferenceAuthError('GCP_STS_INVALID_RESPONSE');
      }
      const result = await postJson(fetch,
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${config.account}:generateIdToken`,
        { audience, includeEmail: true }, signal, 'GCP_IAM', sts.access_token);
      const claims = readClaims(result?.token);
      const expiry = Math.min(sourceExpiry, expiresAt(claims));
      if (sourceExpiry <= now()) throw inferenceAuthError('VERCEL_OIDC_EXPIRED');
      if (claims?.aud !== audience || claims.email !== config.account || expiry <= now()) {
        throw inferenceAuthError('GCP_IAM_INVALID_RESPONSE');
      }
      if (expiry - refreshMarginMs > now()) {
        if (cache.size >= maxEntries) cache.delete(cache.keys().next().value);
        cache.set(key, { token: result.token, expiry });
      }
      return result.token;
    })();
    refreshing.set(key, refresh);
    try { return await refresh; }
    finally { refreshing.delete(key); }
  };
}

export const getGoogleIdToken = createGoogleIdTokenProvider();

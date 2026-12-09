import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../middleware/errorHandler.js';
import { inferenceAuthError, isCloudRunAudience, isCompactJwt } from './googleWorkloadIdentity.js';

const modelScript = fileURLToPath(new URL('../cnn_model/cnn_model/serve.py', import.meta.url));
const inferenceUrl = 'http://127.0.0.1:5075';
const startupTimeoutMs = 240_000;
const predictionTimeoutMs = 240_000;
const renderPredictionTimeoutMs = 60_000;
const renderOriginPattern = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.onrender\.com\/?$/i;
const invalidPrediction = () => new ApiError(502, 'The AI model returned an invalid response.');
const labels = {
  acne: ['No acne detected', 'Mild acne estimate', 'Moderate acne estimate', 'Severe acne estimate'],
  skinTone: ['Very light', 'Light', 'Medium', 'Tan', 'Brown', 'Dark'],
  genderEstimate: ['Male', 'Female'],
};
const attributeLabels = new Set([
  'Arched eyebrows', 'Bushy eyebrows', 'Narrow eyes', 'Big lips',
  'Big nose', 'Pointy nose', 'High cheekbones', 'Oval face',
]);
let worker;
let workerToken;
let startup;

const unavailable = message => new ApiError(503, message, { expose: true });

function externalInference(provider) {
  const configured = process.env.CNN_INFERENCE_URL?.trim();
  if (provider === 'render' && !renderOriginPattern.test(configured ?? '')) {
    throw inferenceAuthError('RENDER_INFERENCE_URL_INVALID');
  }
  if (!configured) return;

  let url;
  try { url = new URL(configured); }
  catch { throw unavailable('AI analysis is unavailable due to an invalid inference URL configuration.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && ['development', 'test'].includes(process.env.NODE_ENV ?? 'development');
  if (!/^https?:\/\//i.test(configured) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw unavailable('AI analysis is unavailable due to an invalid inference URL configuration.');
  }
  const token = process.env.CNN_INFERENCE_TOKEN?.trim();
  if ((!token && !local) || (token && !/^[\x21-\x7e]+$/.test(token))) {
    throw unavailable('AI analysis is unavailable due to an invalid inference authentication configuration.');
  }
  return { url: url.origin, token };
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validatePredictions(value) {
  if (!isRecord(value) ||
      !Object.entries(labels).every(([field, options]) => {
        const prediction = value[field];
        return isRecord(prediction) && Number.isInteger(prediction.classId) &&
          prediction.classId >= 0 && prediction.classId < options.length &&
          prediction.label === options[prediction.classId];
      }) ||
      !(value.ageEstimateYears === null ||
        (Number.isFinite(value.ageEstimateYears) && value.ageEstimateYears >= 0 && value.ageEstimateYears <= 120)) ||
      !Number.isFinite(value.portraitScore) || !Number.isFinite(value.faceQualityScore) ||
      !Array.isArray(value.facialAttributes) ||
      !value.facialAttributes.every(label => attributeLabels.has(label)) ||
      new Set(value.facialAttributes).size !== value.facialAttributes.length) {
    throw invalidPrediction();
  }
  return value;
}

function resetWorker(child) {
  if (worker !== child) return;
  worker = undefined;
  workerToken = undefined;
  startup = undefined;
}

async function waitForWorker(child, token, state) {
  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    if (state.exited || child.exitCode !== null) {
      throw unavailable('AI analysis is unavailable. Check the Python model dependencies and checkpoint files.');
    }

    try {
      const response = await fetch(`${inferenceUrl}/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return;
      if (response.status !== 401) {
        throw unavailable('The AI model service could not be reached.');
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
    }

    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw unavailable('AI models took too long to start. Try again after checking the backend logs.');
}

async function ensureWorker() {
  if (startup) return startup;

  const token = randomBytes(32).toString('hex');
  const child = spawn(process.env.CNN_PYTHON_PATH?.trim() || 'python', [modelScript], {
    cwd: fileURLToPath(new URL('../cnn_model/cnn_model/', import.meta.url)),
    env: {
      PATH: process.env.PATH ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? '',
      WINDIR: process.env.WINDIR ?? '',
      USERPROFILE: process.env.USERPROFILE ?? '',
      APPDATA: process.env.APPDATA ?? '',
      LOCALAPPDATA: process.env.LOCALAPPDATA ?? '',
      HOME: process.env.HOME ?? '',
      TEMP: process.env.TEMP ?? '',
      TMP: process.env.TMP ?? '',
      PYTHONUNBUFFERED: '1',
      CNN_INFERENCE_PORT: '5075',
      CNN_INFERENCE_TOKEN: token,
    },
    stdio: 'ignore',
    windowsHide: true,
  });

  worker = child;
  workerToken = token;
  const state = { exited: false };
  child.once('error', error => {
    state.exited = true;
    console.error('CNN inference worker could not start:', error.code ?? error.name);
    resetWorker(child);
  });
  child.once('exit', (code, signal) => {
    state.exited = true;
    if (code !== 0) console.error('CNN inference worker stopped unexpectedly:', code ?? signal ?? 'unknown');
    resetWorker(child);
  });

  startup = waitForWorker(child, token, state).catch(error => {
    child.kill();
    resetWorker(child);
    if (error instanceof ApiError) throw error;
    throw unavailable('AI analysis is unavailable. Check the Python model dependencies and checkpoint files.');
  });
  return startup;
}

process.once('exit', () => worker?.kill());

export async function analyzeImageWithCnn(imageBuffer, provideGoogleIdToken) {
  const provider = process.env.CNN_INFERENCE_PROVIDER?.trim();
  if (provider && !['render', 'cloud-run', 'modal'].includes(provider)) {
    throw inferenceAuthError('CNN_INFERENCE_PROVIDER_INVALID');
  }
  const render = provider === 'render';
  const modal = provider === 'modal';
  console.log('[CNN DEBUG]', {
  provider,
  render,
  modal,
  vercelEnv: process.env.VERCEL_ENV,
});
  const hosted = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1' ||
    Boolean(process.env.VERCEL_ENV) || Boolean(provider);
  let target = externalInference(provider);
  if (provider && !target) {
    throw unavailable('AI analysis is unavailable because the configured inference service URL is missing.');
  }
  let googleIdToken;
  if (hosted) {
    if (process.env.VERCEL_ENV !== 'production') throw inferenceAuthError('VERCEL_ENV_NOT_PRODUCTION');
    if (!render && !modal) {
      if (!target?.token || typeof provideGoogleIdToken !== 'function') {
        throw inferenceAuthError('CLOUD_RUN_AUTH_CONFIG_INVALID');
      }
      if (!isCloudRunAudience(target.url)) throw inferenceAuthError('CLOUD_RUN_AUDIENCE_INVALID');
      googleIdToken = await provideGoogleIdToken(target.url);
      if (!isCompactJwt(googleIdToken)) throw inferenceAuthError('GCP_IAM_INVALID_RESPONSE');
    }
  }
  if (!target) {
    await ensureWorker();
    if (!workerToken || !worker) {
      throw unavailable('AI analysis is unavailable. Restart the backend and try again.');
    }
    target = { url: inferenceUrl, token: workerToken };
  }

  const signal = AbortSignal.timeout(render ? renderPredictionTimeoutMs : predictionTimeoutMs);
  let response;
  try {
    response = await fetch(`${target.url}/predict`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
        ...(googleIdToken ? { 'X-Serverless-Authorization': `Bearer ${googleIdToken}` } : {}),
        'Content-Type': 'application/octet-stream',
      },
      body: imageBuffer,
      signal,
    });
  } catch (error) {
    if (render && (signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError')) {
      throw inferenceAuthError('RENDER_INFERENCE_TIMEOUT');
    }
    throw unavailable('The AI model service could not analyze the image. Try again later.');
  }

  if (!response.ok) {
    if (hosted && [401, 403].includes(response.status)) {
      if (render) throw inferenceAuthError('RENDER_INFERENCE_AUTH_DENIED');
      if (modal) throw unavailable('The AI model service rejected the authentication request.');
      throw inferenceAuthError('CLOUD_RUN_AUTH_DENIED');
    }
    if (render && response.status === 503) throw inferenceAuthError('RENDER_INFERENCE_UNAVAILABLE');
    if (modal && response.status === 503) {
      throw unavailable('The Modal AI model service is temporarily unavailable.');
    }
    if (response.status === 413) throw new ApiError(413, 'The processed image is too large for analysis.');
    if (response.status === 422) {
      const errorPayload = await response.json().catch(() => null);
      if (
        errorPayload &&
        typeof errorPayload.error === 'string' &&
        (errorPayload.faceDetected === false || /not a face|no human face/i.test(errorPayload.error))
      ) {
        throw new ApiError(422, errorPayload.error, { expose: true });
      }
      throw new ApiError(422, 'The image could not be analyzed by the configured model.');
    }
    throw invalidPrediction();
  }

  let result;
  try {
    result = await response.json();
  } catch (error) {
    if (render && (signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError')) {
      throw inferenceAuthError('RENDER_INFERENCE_TIMEOUT');
    }
    throw invalidPrediction();
  }
  return validatePredictions(result?.predictions);
}

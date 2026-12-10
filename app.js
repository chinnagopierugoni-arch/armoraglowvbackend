
import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';

import adminRoutes from './routes/adminRoutes.js';
import authRoutes from './routes/authRoutes.js';
import cashfreePageRoutes from './routes/cashfreePageRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';
import customerRoutes from './routes/customerRoutes.js';
import enquiryRoutes from './routes/enquiryRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import productRoutes from './routes/productRoutes.js';

import {
  ApiError,
  errorHandler,
  notFoundHandler,
} from './middleware/errorHandler.js';
import {
  fetchPublicCatalogSnapshot,
  storeRealtimeHub,
} from './services/storeRealtimeSync.js';

function configuredOrigins() {
  const configured = [
    process.env.FRONTEND_URL,
    process.env.ADMIN_FRONTEND_URL,
    ...(process.env.CORS_ORIGINS ?? '').split(','),
  ]
    .filter(Boolean)
    .map(value => value.trim())
    .filter(Boolean);

  if (!configured.length) {
    throw new Error(
      'Configure FRONTEND_URL, ADMIN_FRONTEND_URL, or CORS_ORIGINS before starting the API.'
    );
  }

  return new Set(configured.map(value => {
    let url;

    try {
      url = new URL(value);
    } catch {
      throw new Error(
        'Every configured CORS origin must be a valid absolute URL.'
      );
    }

    if (url.origin !== value.replace(/\/+$/, '')) {
      throw new Error(
        'CORS entries must contain an origin only, without a path.'
      );
    }

    return url.origin;
  }));
}

const allowedOrigins = configuredOrigins();
const app = express();
if (process.env.NODE_ENV === 'production' || process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
}

const publicApiLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  handler(_request, response) {
    response.status(429).json({
      success: false,
      error: 'Too many requests. Try again later.',
    });
  },
});

const customerApiLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

const authAndSyncLimit = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  handler(_request, response) {
    response.status(429).json({
      success: false,
      error: 'Too many requests. Try again shortly.',
    });
  },
});

app.disable('x-powered-by');
app.use(helmet());

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) {
      callback(null, true);
      return;
    }

    callback(new ApiError(403, 'Origin is not allowed.'));
  },
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Preserve raw request body for payment webhook verification.
app.use(
  '/api/payments',
  publicApiLimit,
  express.raw({ type: 'application/json', limit: '64kb' }),
  paymentRoutes
);

// Auth & sync endpoints accept up to 256kb so synced avatars fit cleanly.
app.use('/auth', authAndSyncLimit, express.json({ limit: '256kb', strict: true }), authRoutes);
app.use('/api/auth', authAndSyncLimit, express.json({ limit: '256kb', strict: true }), authRoutes);

// Parse JSON for the remaining API routes.
app.use(express.json({ limit: '16kb', strict: true }));

app.get('/', (_request, response) => {
  response.json({
    success: true,
    message: 'AromaGlowV Backend is Running',
  });
});

app.get('/health', (_request, response) => {
  response.json({
    success: true,
    message: 'AromaGlowV Backend is Running',
  });
});

app.get('/healthz', (_request, response) => {
  response.json({
    success: true,
    message: 'AromaGlowV Backend is Running',
  });
});

app.get('/api/products/media/:mediaId', publicApiLimit, async (request, response) => {
  try {
    const { mediaId } = request.params;
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(mediaId)) {
      response.status(404).end();
      return;
    }
    const { db } = await import('./config/firebase.js');
    const doc = await db.collection('productMedia').doc(mediaId).get();
    const base64 = doc.exists ? doc.get('base64') : null;
    if (!base64 || typeof base64 !== 'string') {
      response.status(404).end();
      return;
    }
    const contentType = doc.get('contentType') || 'image/webp';
    response.set({
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=86400',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    response.send(Buffer.from(base64, 'base64'));
  } catch {
    response.status(500).end();
  }
});

app.get('/api/products/stream', async (request, response) => {
  let db = null;
  try {
    ({ db } = await import('./config/firebase.js'));
    storeRealtimeHub.startWatchers(db);
  } catch {}

  response.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders?.();

  const writeCatalog = payload => {
    response.write(`event: catalog\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  if (db) {
    const initial = await storeRealtimeHub.refreshAndBroadcastCatalog(db) ||
      storeRealtimeHub.getCachedCatalog() || { products: [], categories: [], updatedAtMs: Date.now() };
    writeCatalog(initial);
  } else {
    writeCatalog({ products: [], categories: [], updatedAtMs: Date.now() });
  }

  const unsubscribe = storeRealtimeHub.subscribePublicCatalog(writeCatalog);
  const ping = setInterval(() => {
    response.write(': ping\n\n');
  }, 25_000);

  request.on('close', () => {
    clearInterval(ping);
    unsubscribe();
    response.end();
  });
});

app.get('/api/products', publicApiLimit, async (_request, response) => {
  try {
    const { db } = await import('./config/firebase.js');
    storeRealtimeHub.startWatchers(db);
    const snapshot = await fetchPublicCatalogSnapshot(db);
    response.set('Cache-Control', 'no-store');
    response.json({
      success: true,
      data: snapshot.products,
      categories: snapshot.categories,
    });
  } catch {
    response.json({ success: true, data: [], categories: [] });
  }
});

app.use('/api/products', publicApiLimit, productRoutes);
app.use('/api/enquiries', publicApiLimit, enquiryRoutes);
app.use('/api/customers', publicApiLimit, customerRoutes);
app.use('/api/orders', customerApiLimit, orderRoutes);
app.use('/api/admin', adminRoutes);

// Hosted mobile Cashfree launcher & return landing page.
app.use('/pay', publicApiLimit, cashfreePageRoutes);

// Shiprocket tracking webhook.
app.use('/api/webhooks', webhookRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;

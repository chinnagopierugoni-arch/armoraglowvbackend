import { Router } from 'express';

const router = Router();
const SESSION_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;
const ORDER_NUMBER_PATTERN = /^AG-[A-F0-9]{16}$/;

function setCheckoutCsp(response) {
  response.set(
    'Content-Security-Policy',
    "default-src 'self' https://sdk.cashfree.com https://*.cashfree.com; " +
      "script-src 'self' https://sdk.cashfree.com https://*.cashfree.com; " +
      'connect-src https://*.cashfree.com; ' +
      'frame-src https://sdk.cashfree.com https://*.cashfree.com; ' +
      'child-src https://sdk.cashfree.com https://*.cashfree.com blob:; ' +
      "img-src 'self' https://*.cashfree.com data: blob:; " +
      "font-src 'self' https://*.cashfree.com data:; " +
      "form-action 'self' https://*.cashfree.com upi: phonepe: tez: paytmmp: bhim:; " +
      "style-src 'self' 'unsafe-inline';",
  );
}

router.get('/cashfree.js', (_request, response) => {
  response.type('application/javascript; charset=utf-8');
  response.send(`(function () {
  var params = new URLSearchParams(window.location.search);
  var session = (params.get('session') || '').trim();
  var env = params.get('env') === 'sandbox' ? 'sandbox' : 'production';
  var statusEl = document.getElementById('status');
  var btn = document.getElementById('pay-btn');

  function launchCheckout() {
    if (!session || typeof window.Cashfree !== 'function') {
      if (statusEl) statusEl.textContent = 'Could not load Cashfree checkout. Tap below to retry.';
      return;
    }
    try {
      var cf = window.Cashfree({ mode: env });
      cf.checkout({ paymentSessionId: session, redirectTarget: '_self' });
    } catch (err) {
      if (statusEl) statusEl.textContent = 'Could not open Cashfree checkout. Tap Retry below.';
    }
  }

  if (btn) btn.addEventListener('click', launchCheckout);
  window.addEventListener('load', function () {
    setTimeout(launchCheckout, 150);
  });
})();`);
});

router.get('/cashfree', (request, response) => {
  const session = typeof request.query.session === 'string' ? request.query.session.trim() : '';
  if (!SESSION_PATTERN.test(session)) {
    response.status(400).type('text/plain; charset=utf-8').send('Invalid Cashfree checkout session.');
    return;
  }

  setCheckoutCsp(response);
  response.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AromaGlowv • Secure UPI Payment</title>
  <script src="https://sdk.cashfree.com/js/v3/cashfree.js"></script>
  <script defer src="/pay/cashfree.js"></script>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background:#FBF8F3; color:#231F1A; margin:0; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:24px; }
    .card { max-width:380px; width:100%; background:#fff; border:1px solid #E8DFD1; border-radius:20px; padding:28px 24px; text-align:center; box-shadow:0 8px 24px rgba(35,31,26,0.06); }
    h1 { font-size:22px; margin:0 0 8px; }
    p { font-size:14px; color:#5C5349; line-height:1.5; margin:0 0 20px; }
    button { background:#231F1A; color:#fff; border:0; border-radius:999px; padding:13px 24px; font-size:14px; font-weight:600; cursor:pointer; width:100%; }
  </style>
</head>
<body>
  <div class="card">
    <h1>AromaGlowv Checkout</h1>
    <p id="status">Opening Cashfree secure UPI checkout…</p>
    <button id="pay-btn" type="button">Open UPI Payment</button>
  </div>
</body>
</html>`);
});

router.get('/cashfree-return.js', (_request, response) => {
  response.type('application/javascript; charset=utf-8');
  response.send(`(function () {
  var btn = document.getElementById('open-app-btn');
  var url = btn && btn.getAttribute('href');
  if (!url) return;
  try {
    window.location.replace(url);
  } catch (e) {}
  setTimeout(function () {
    var fallback = btn && btn.getAttribute('data-fallback');
    if (fallback) window.location.href = fallback;
  }, 550);
})();`);
});

router.get('/cashfree/return', (request, response) => {
  const rawOrder = typeof request.query.payment_order === 'string'
    ? request.query.payment_order.trim()
    : (typeof request.query.order_id === 'string' ? request.query.order_id.trim() : '');
  const safeOrder = ORDER_NUMBER_PATTERN.test(rawOrder) ? rawOrder : '';
  const query = safeOrder ? `?payment_order=${encodeURIComponent(safeOrder)}` : '';
  const customSchemeUrl = `aromaglowv://payment-return${query}`;
  const androidIntentUrl =
    `intent://payment-return${query}#Intent;scheme=aromaglowv;package=com.aromaglowv.aromaglowv_user_app;S.browser_fallback_url=${encodeURIComponent(customSchemeUrl)};end`;

  response.set(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';",
  );
  response.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="1;url=${customSchemeUrl}" />
  <title>AromaGlowv • Return to App</title>
  <script defer src="/pay/cashfree-return.js"></script>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background:#FBF8F3; color:#231F1A; margin:0; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:24px; }
    .card { max-width:380px; width:100%; background:#fff; border:1px solid #E8DFD1; border-radius:20px; padding:28px 24px; text-align:center; box-shadow:0 8px 24px rgba(35,31,26,0.06); }
    h1 { font-size:22px; margin:0 0 10px; }
    p { font-size:14px; color:#5C5349; line-height:1.55; margin:0 0 18px; }
    .order { font-weight:700; color:#231F1A; margin-bottom:10px; }
    .btn { display:inline-block; background:#231F1A; color:#fff; text-decoration:none; border-radius:999px; padding:13px 24px; font-size:14px; font-weight:600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Returning to AromaGlowv…</h1>
    ${safeOrder ? `<p class="order">Order ${safeOrder}</p>` : ''}
    <p>Taking you back into the <strong>AromaGlowv</strong> app to confirm your payment and show live order status.</p>
    <a id="open-app-btn" class="btn" href="${androidIntentUrl}" data-fallback="${customSchemeUrl}">Open AromaGlowv App</a>
  </div>
</body>
</html>`);
});

export default router;

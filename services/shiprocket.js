
import { ApiError } from '../middleware/errorHandler.js';

const SHIPROCKET_BASE_URL =
  'https://apiv2.shiprocket.in/v1/external';

let cachedToken = null;
let tokenExpiresAt = 0;
let pendingAuthentication = null;

function bookingError(message, outcome, statusCode = 502) {
  const error = new ApiError(statusCode, message, { expose: true });
  error.bookingOutcome = outcome;
  return error;
}

function classifyShiprocketHttpError(status) {
  return status >= 400 && status < 500 && status !== 409
    ? 'not_created'
    : 'unknown';
}

export async function calculateShippingRates({
  pickupPostcode,
  deliveryPostcode,
  weight,
  cod = false,
  authenticate = authenticateShiprocket,
  fetchImpl = globalThis.fetch,
}) {
  const result = await checkCourierServiceability({
    pickupPostcode,
    deliveryPostcode,
    weight,
    cod,
    authenticate,
    fetchImpl,
  });

  const couriers =
    result?.data?.available_courier_companies ?? [];

  return {
    pickupPostcode: String(pickupPostcode),
    deliveryPostcode: String(deliveryPostcode),
    weight,
    cod,
    availableCouriers: couriers
      .filter(courier => Number(courier.blocked) === 0)
      .map(courier => ({
        courierId: courier.courier_company_id,
        courierName: courier.courier_name,
        rate: Number(courier.rate ?? courier.freight_charge ?? 0),
        estimatedDeliveryDays: courier.estimated_delivery_days,
        estimatedDeliveryDate: courier.etd,
        rating: courier.rating,
        codAvailable: Number(courier.cod) === 1,
        recommended:
          courier.courier_company_id ===
          result?.data?.recommended_courier_company_id,
      }))
      .filter(courier =>
        Number.isFinite(courier.rate) && courier.rate > 0
      ),
  };
}

export async function authenticateShiprocket({
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const email = env.SHIPROCKET_EMAIL?.trim();
  const password = env.SHIPROCKET_PASSWORD;

  if (!email || !password) {
    throw new ApiError(
      503,
      'Shiprocket is not configured on the backend. Add SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD.',
      { expose: true },
    );
  }

  const useCache = env === process.env && fetchImpl === globalThis.fetch;
  if (useCache && cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }

  if (useCache && pendingAuthentication) {
    return pendingAuthentication;
  }

  const performAuth = async () => {
    let response;
    try {
      response = await fetchImpl(
        `${SHIPROCKET_BASE_URL}/auth/login`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email, password }),
          signal: AbortSignal.timeout(15000),
        },
      );
    } catch {
      throw new ApiError(
        502,
        'Could not reach Shiprocket for authentication. Try again later.',
        { expose: true },
      );
    }

    let result;
    try {
      result = await response.json();
    } catch {
      throw new ApiError(
        502,
        `Shiprocket authentication failed (${response.status}).`,
        { expose: true },
      );
    }

    if (!response.ok) {
      const detail =
        typeof result?.message === 'string' && result.message.trim()
          ? ` ${result.message.trim()}`
          : '';
      throw new ApiError(
        502,
        `Shiprocket authentication failed (${response.status}).${detail}`.slice(0, 500),
        { expose: true },
      );
    }

    if (
      typeof result?.token !== 'string' ||
      !result.token.trim()
    ) {
      throw new ApiError(
        502,
        'Invalid Shiprocket authentication response.',
        { expose: true },
      );
    }

    if (useCache) {
      cachedToken = result.token;
      tokenExpiresAt =
        Date.now() + 9 * 24 * 60 * 60 * 1000;
    }

    return result.token;
  };

  if (!useCache) {
    return performAuth();
  }

  pendingAuthentication = performAuth();

  try {
    return await pendingAuthentication;
  } finally {
    pendingAuthentication = null;
  }
}

async function shiprocketRequest(
  path,
  {
    method = 'GET',
    body,
    token: providedToken,
    classifyHttpError = classifyShiprocketHttpError,
    authenticate = authenticateShiprocket,
  } = {},
  fetchImpl = globalThis.fetch,
) {
  const token = providedToken ?? await authenticate();

  const options = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(20000),
  };

  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetchImpl(`${SHIPROCKET_BASE_URL}${path}`, options);
  } catch {
    throw bookingError(
      'Could not reach Shiprocket. Try again later.',
      'unknown',
      502,
    );
  }

  if (response.status === 401 && providedToken === undefined) {
    cachedToken = null;
    tokenExpiresAt = 0;
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw bookingError(
      'Shiprocket returned an invalid response.',
      classifyHttpError(response.status),
      502,
    );
  }

  if (!response.ok) {
    const message =
      typeof result?.message === 'string'
        ? result.message
        : typeof result?.error === 'string'
          ? result.error
          : `Shiprocket API request failed (${response.status}).`;

    throw bookingError(
      message.slice(0, 500),
      classifyHttpError(response.status),
      502,
    );
  }

  return result;
}

export async function createShiprocketOrder(
  payload,
  { authenticate = authenticateShiprocket, fetchImpl = globalThis.fetch } = {},
) {
  let token;
  try {
    token = await authenticate();
  } catch {
    throw bookingError(
      'Shiprocket authentication failed before order creation.',
      'not_created',
    );
  }

  if (typeof token !== 'string' || !token.trim()) {
    throw bookingError(
      'Shiprocket authentication failed before order creation.',
      'not_created',
    );
  }

  let result;
  try {
    result = await shiprocketRequest(
      '/orders/create/adhoc',
      { method: 'POST', body: payload, token },
      fetchImpl,
    );
  } catch (error) {
    if (error?.bookingOutcome) throw error;

    throw bookingError(
      'Shiprocket order creation outcome could not be confirmed.',
      'unknown',
    );
  }

  const statusCode = Number(result?.status_code);
  if (statusCode >= 400 && statusCode < 500) {
    throw bookingError('Shiprocket rejected order creation.', 'not_created');
  }
  if (statusCode >= 500) {
    throw bookingError(
      'Shiprocket order creation outcome could not be confirmed.',
      'unknown',
    );
  }

  return result;
}

export async function assignShiprocketAwb(
  shipmentId,
  { authenticate = authenticateShiprocket, fetchImpl = globalThis.fetch } = {},
) {
  if (!Number.isSafeInteger(shipmentId) || shipmentId <= 0) {
    throw new Error('Shiprocket shipment ID must be a positive safe integer.');
  }

  let token;
  try {
    token = await authenticate();
  } catch {
    throw bookingError(
      'Shiprocket authentication failed before AWB assignment.',
      'not_created',
    );
  }

  if (typeof token !== 'string' || !token.trim()) {
    throw bookingError(
      'Shiprocket authentication failed before AWB assignment.',
      'not_created',
    );
  }

  let result;
  try {
    result = await shiprocketRequest(
      '/courier/assign/awb',
      {
        method: 'POST',
        body: { shipment_id: shipmentId },
        token,
        classifyHttpError: () => 'unknown',
      },
      fetchImpl,
    );
  } catch (error) {
    if (error?.bookingOutcome) throw error;

    throw bookingError(
      'Shiprocket AWB assignment outcome could not be confirmed.',
      'unknown',
    );
  }

  const statusCode = Number(result?.status_code);
  if (statusCode >= 400) {
    throw bookingError(
      'Shiprocket AWB assignment outcome could not be confirmed.',
      'unknown',
    );
  }
  if (
    result?.awb_assign_status !== 1 ||
    typeof result?.response?.data?.awb_code !== 'string' ||
    !result.response.data.awb_code.trim()
  ) {
    throw bookingError(
      'Shiprocket AWB assignment outcome could not be confirmed.',
      'unknown',
    );
  }

  return result;
}

function validShiprocketLabelUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;

  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !!url.hostname &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export async function generateShiprocketLabel(
  shipmentId,
  { authenticate = authenticateShiprocket, fetchImpl = globalThis.fetch } = {},
) {
  if (!Number.isSafeInteger(shipmentId) || shipmentId <= 0) {
    throw new Error('Shiprocket shipment ID must be a positive safe integer.');
  }

  let token;
  try {
    token = await authenticate();
  } catch {
    throw bookingError(
      'Shiprocket authentication failed before label generation.',
      'unknown',
    );
  }

  if (typeof token !== 'string' || !token.trim()) {
    throw bookingError(
      'Shiprocket authentication failed before label generation.',
      'unknown',
    );
  }

  let result;
  try {
    result = await shiprocketRequest(
      '/courier/generate/label',
      {
        method: 'POST',
        body: { shipment_id: [shipmentId] },
        token,
        classifyHttpError: () => 'unknown',
      },
      fetchImpl,
    );
  } catch (error) {
    if (error?.bookingOutcome) throw error;

    throw bookingError(
      'Shiprocket label generation outcome could not be confirmed.',
      'unknown',
    );
  }

  if (
    Number(result?.status_code) >= 400 ||
    result?.label_created !== 1 ||
    !validShiprocketLabelUrl(result?.label_url)
  ) {
    throw bookingError(
      'Shiprocket label generation outcome could not be confirmed.',
      'unknown',
    );
  }

  return result;
}

export async function checkCourierServiceability({
  pickupPostcode,
  deliveryPostcode,
  weight,
  cod = false,
  authenticate = authenticateShiprocket,
  fetchImpl = globalThis.fetch,
}) {
  if (!/^\d{6}$/.test(String(pickupPostcode))) {
    throw new ApiError(400, 'Invalid pickup PIN code.');
  }

  if (!/^\d{6}$/.test(String(deliveryPostcode))) {
    throw new ApiError(400, 'Invalid delivery PIN code.');
  }

  if (
    typeof weight !== 'number' ||
    !Number.isFinite(weight) ||
    weight <= 0
  ) {
    throw new ApiError(400, 'Weight must be a positive number in kilograms.');
  }

  const params = new URLSearchParams({
    pickup_postcode: String(pickupPostcode),
    delivery_postcode: String(deliveryPostcode),
    weight: String(weight),
    cod: cod ? '1' : '0',
  });

  return shiprocketRequest(
    `/courier/serviceability/?${params.toString()}`,
    { authenticate },
    fetchImpl,
  );
}

export async function listShiprocketPickupLocations({
  authenticate = authenticateShiprocket,
  fetchImpl = globalThis.fetch,
} = {}) {
  const result = await shiprocketRequest(
    '/settings/company/pickup',
    { authenticate },
    fetchImpl,
  );

  const locations = result?.data?.shipping_address;

  if (!Array.isArray(locations)) {
    throw new ApiError(
      502,
      'Shiprocket returned an unexpected pickup-location response.',
      { expose: true },
    );
  }

  return locations.map(location => ({
    id: location.id,
    name: location.pickup_location,
    postcode: String(location.pin_code ?? ''),
    city: location.city ?? '',
    state: location.state ?? '',
    active: location.is_active,
  }));
}

export async function testShiprocketConnection(options = {}) {
  await authenticateShiprocket(options);

  return {
    connected: true,
    message: 'Shiprocket connection successful',
  };
}

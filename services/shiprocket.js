
const SHIPROCKET_BASE_URL =
  'https://apiv2.shiprocket.in/v1/external';

let cachedToken = null;
let tokenExpiresAt = 0;
let pendingAuthentication = null;

function bookingError(message, outcome) {
  const error = new Error(message);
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
}) {
  const result = await checkCourierServiceability({
    pickupPostcode,
    deliveryPostcode,
    weight,
    cod,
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

export async function authenticateShiprocket() {
  const email = process.env.SHIPROCKET_EMAIL?.trim();
  const password = process.env.SHIPROCKET_PASSWORD;

  if (!email || !password) {
    throw new Error('Shiprocket credentials are not configured.');
  }

  if (cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }

  if (pendingAuthentication) {
    return pendingAuthentication;
  }

  pendingAuthentication = (async () => {
    const response = await fetch(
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

    if (!response.ok) {
      throw new Error(
        `Shiprocket authentication failed (${response.status}).`,
      );
    }

    const result = await response.json();

    if (
      typeof result.token !== 'string' ||
      !result.token.trim()
    ) {
      throw new Error('Invalid Shiprocket authentication response.');
    }

    cachedToken = result.token;
    tokenExpiresAt =
      Date.now() + 9 * 24 * 60 * 60 * 1000;

    return cachedToken;
  })();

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
  } = {},
  fetchImpl = globalThis.fetch,
) {
  const token = providedToken ?? await authenticateShiprocket();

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

  const response = await fetchImpl(`${SHIPROCKET_BASE_URL}${path}`, options);

  let result;
  try {
    result = await response.json();
  } catch {
    throw bookingError(
      'Shiprocket returned an invalid response.',
      classifyHttpError(response.status),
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
}) {
  if (!/^\d{6}$/.test(String(pickupPostcode))) {
    throw new Error('Invalid pickup PIN code.');
  }

  if (!/^\d{6}$/.test(String(deliveryPostcode))) {
    throw new Error('Invalid delivery PIN code.');
  }

  if (
    typeof weight !== 'number' ||
    !Number.isFinite(weight) ||
    weight <= 0
  ) {
    throw new Error('Weight must be a positive number in kilograms.');
  }

  const params = new URLSearchParams({
    pickup_postcode: String(pickupPostcode),
    delivery_postcode: String(deliveryPostcode),
    weight: String(weight),
    cod: cod ? '1' : '0',
  });

  return shiprocketRequest(
    `/courier/serviceability/?${params.toString()}`,
  );
}

export async function listShiprocketPickupLocations() {
  const result = await shiprocketRequest(
    '/settings/company/pickup',
  );

  const locations = result?.data?.shipping_address;

  if (!Array.isArray(locations)) {
    throw new Error(
      'Shiprocket returned an unexpected pickup-location response.',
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

export async function testShiprocketConnection() {
  await authenticateShiprocket();

  return {
    connected: true,
    message: 'Shiprocket connection successful',
  };
}

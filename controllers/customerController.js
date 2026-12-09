import { createHash } from 'node:crypto';
import { FieldValue } from '../functions/shared/firebaseAdmin.js';
import { db } from '../config/firebase.js';
import { normalizeEmail, normalizePhone, normalizeText, requireObjectBody } from '../utils/validation.js';

export async function createCustomer(request, response) {
  const body = requireObjectBody(request.body);
  const email = normalizeEmail(body.email);
  const customerId = createHash('sha256').update(email).digest('hex');
  const customerRef = db.collection('customers').doc(customerId);
  const customer = {
    name: normalizeText(body.fullName ?? body.name, 'Full name', { required: true, maxLength: 120 }),
    email,
    phone: normalizePhone(body.phoneNumber ?? body.phone, { required: true }),
    city: normalizeText(body.city, 'City', { required: true, maxLength: 100 }),
    state: normalizeText(body.state, 'State', { required: true, maxLength: 100 }),
    country: normalizeText(body.country, 'Country', { required: true, maxLength: 100 }),
  };

  await db.runTransaction(async transaction => {
    const existing = await transaction.get(customerRef);
    if (existing.exists) return;
    transaction.create(customerRef, {
      ...customer,
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  response.status(202).json({ success: true, id: customerRef.id });
}

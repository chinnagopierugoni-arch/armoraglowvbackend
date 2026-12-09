import { FieldValue } from '../functions/shared/firebaseAdmin.js';
import { db } from '../config/firebase.js';
import { normalizeEmail, normalizePhone, normalizeText, requireObjectBody } from '../utils/validation.js';

export async function createEnquiry(request, response) {
  const body = requireObjectBody(request.body);
  const enquiry = {
    name: normalizeText(body.name, 'Name', { required: true, maxLength: 120 }),
    email: normalizeEmail(body.email),
    phone: normalizePhone(body.phone),
    subject: normalizeText(body.subject, 'Subject', { maxLength: 150 }),
    message: normalizeText(body.message, 'Message', { required: true, maxLength: 5000, multiline: true }),
    status: 'new',
    createdAt: FieldValue.serverTimestamp(),
  };

  const saved = await db.collection('enquiries').add(enquiry);
  response.status(201).json({ success: true, id: saved.id });
}

import { randomUUID } from 'node:crypto';
import { FieldValue } from '../functions/shared/firebaseAdmin.js';
import { db } from '../config/firebase.js';
import { ApiError } from '../middleware/errorHandler.js';
import {
  authenticatedCloudinaryUrl,
  uploadCloudinaryImage,
} from '../services/cloudinary.js';
import { analyzeImageWithCnn } from '../services/cnnInference.js';
import { getGoogleIdToken, readVercelOidcToken } from '../services/googleWorkloadIdentity.js';
import { removeOrQueueImage } from './mediaCleanup.js';
import { transformUploadedImage } from '../utils/imageValidation.js';
import { parseSkinReportMetadata } from '../utils/skinReportValidation.js';

const reportCollection = uid => db.collection('profiles').doc(uid).collection('skinReports');
const imagePrefix = uid => `aromaglow/skin-reports/${uid}/`;
const reportIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function reportReference(uid, reportId) {
  if (typeof reportId !== 'string' || !reportIdPattern.test(reportId)) {
    throw new ApiError(400, 'Skin report identifier is invalid.');
  }
  return reportCollection(uid).doc(reportId);
}

function serializeReport(snapshot) {
  const data = snapshot.data();
  const date = data.createdAt?.toDate();
  return {
    id: snapshot.id,
    date: date?.toISOString() ?? null,
    skinType: data.skinType,
    concerns: data.concerns,
    score: data.predictions.portraitScore,
    predictions: data.predictions,
  };
}

function reportPublicId(snapshot, uid) {
  const publicId = snapshot.get('imagePublicId');
  if (typeof publicId !== 'string' || !publicId.startsWith(imagePrefix(uid))) {
    throw new ApiError(409, 'The saved analysis image reference is invalid.');
  }
  return publicId;
}

export async function createSkinReport(request, response, next) {
  let uploaded;
  try {
    const metadata = parseSkinReportMetadata(request.body?.metadata);

    const uid = request.authenticatedUser.uid;
    const imageBuffer = await transformUploadedImage(request.file, {
      maxBytes: 3 * 1024 * 1024,
      maxDimension: 4096,
    });
    const predictions = await analyzeImageWithCnn(imageBuffer,
      audience => getGoogleIdToken(readVercelOidcToken(request), audience));
    const id = randomUUID();
    uploaded = await uploadCloudinaryImage(imageBuffer, {
      publicId: `${imagePrefix(uid)}${id}`,
      type: 'authenticated',
    });

    const reference = reportCollection(uid).doc(id);
    const report = {
      createdAt: FieldValue.serverTimestamp(),
      imagePublicId: uploaded.public_id,
      skinType: metadata.skinType,
      concerns: metadata.concerns,
      predictions,
    };
    await reference.create(report);
    response.status(201).json({
      success: true,
      data: {
        id,
        date: new Date().toISOString(),
        skinType: report.skinType,
        concerns: report.concerns,
        score: predictions.portraitScore,
        predictions,
      },
    });
  } catch (error) {
    if (uploaded?.public_id) {
      await removeOrQueueImage(db, uploaded.public_id, 'authenticated', 'skin-report-save-failed');
    }
    next(error);
  }
}

export async function listSkinReports(request, response, next) {
  try {
    const snapshot = await reportCollection(request.authenticatedUser.uid)
      .orderBy('createdAt', 'desc')
      .limit(30)
      .get();
    response.json({ success: true, data: snapshot.docs.map(serializeReport) });
  } catch (error) {
    next(error);
  }
}

export async function getSkinReportImage(request, response, next) {
  try {
    const snapshot = await reportReference(request.authenticatedUser.uid, request.params.reportId).get();
    if (!snapshot.exists) throw new ApiError(404, 'Skin report not found.');

    const publicId = reportPublicId(snapshot, request.authenticatedUser.uid);
    const image = await fetch(authenticatedCloudinaryUrl(publicId));
    if (!image.ok) throw new ApiError(502, 'The saved analysis image could not be loaded.');
    const bytes = Buffer.from(await image.arrayBuffer());
    response.set({
      'Cache-Control': 'private, no-store',
      'Content-Type': 'image/webp',
      'X-Content-Type-Options': 'nosniff',
    });
    response.send(bytes);
  } catch (error) {
    next(error);
  }
}

export async function deleteSkinReport(request, response, next) {
  try {
    const reference = reportReference(request.authenticatedUser.uid, request.params.reportId);
    const snapshot = await reference.get();
    if (!snapshot.exists) {
      throw new ApiError(404, 'Skin report not found.');
    }

    const publicId = reportPublicId(snapshot, request.authenticatedUser.uid);
    await reference.delete();
    const imageCleanupPending = await removeOrQueueImage(
      db,
      publicId,
      'authenticated',
      'customer-skin-report-deleted',
    );
    response.json({ success: true, data: { imageCleanupPending } });
  } catch (error) {
    next(error);
  }
}

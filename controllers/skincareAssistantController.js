import { ApiError } from '../middleware/errorHandler.js';
import { buildSkincareRecommendations, parseSkincareAssessment } from '../services/skincareAssistant.js';

export function createSkincareRecommendationHandler(db) {
  return async function skincareRecommendationHandler(request, response, next) {
    try {
      const assessment = parseSkincareAssessment(request.body);
      const uid = request.authenticatedUser.uid;
      let glowScanReport = null;

      if (assessment.useGlowScanReport) {
        const reportSnapshot = await db.collection('profiles')
          .doc(uid)
          .collection('skinReports')
          .doc(assessment.glowScanReportId)
          .get();
        if (!reportSnapshot.exists) throw new ApiError(404, 'The selected GlowScan report was not found.');
        glowScanReport = reportSnapshot.data();
      }

      const productSnapshot = await db.collection('products')
        .where('active', '==', true)
        .limit(200)
        .get();
      const products = productSnapshot.docs.map(entry => ({
        ...entry.data(),
        id: entry.id,
      }));

      response.json({
        success: true,
        data: buildSkincareRecommendations(assessment, products, glowScanReport),
      });
    } catch (error) {
      next(error);
    }
  };
}

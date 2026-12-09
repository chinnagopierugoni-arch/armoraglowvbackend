import { ApiError } from '../middleware/errorHandler.js';

export const skinTypeOptions = ['Oily', 'Dry', 'Combination', 'Normal', 'Sensitive', 'Not sure'];
export const skinConcernOptions = [
  'Acne and pimples', 'Dark spots', 'Pigmentation', 'Uneven skin tone', 'Dryness',
  'Excess oil', 'Dull skin', 'Fine lines and wrinkles', 'Blackheads', 'Large pores', 'Redness',
];
export const skincareGoalOptions = [
  'Clear skin', 'Glowing skin', 'Hydrated skin', 'Oil control',
  'Even skin tone', 'Anti-aging', 'General skin maintenance',
];
export const routineStepOptions = ['cleanser', 'serum', 'treatment', 'moisturizer', 'sunscreen', 'other'];

const sensitivityOptions = new Set(['yes', 'no', 'not_sure']);
const routineOptions = new Set(['yes', 'no', 'sometimes']);
const reportIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const goalConcerns = new Map([
  ['Clear skin', ['Acne and pimples', 'Blackheads', 'Excess oil', 'Large pores']],
  ['Glowing skin', ['Dull skin', 'Uneven skin tone', 'Dark spots', 'Pigmentation']],
  ['Hydrated skin', ['Dryness']],
  ['Oil control', ['Excess oil', 'Large pores']],
  ['Even skin tone', ['Uneven skin tone', 'Dark spots', 'Pigmentation']],
  ['Anti-aging', ['Fine lines and wrinkles']],
  ['General skin maintenance', []],
]);
const concernByNormalizedLabel = new Map(
  skinConcernOptions.map(concern => [normalizeLabel(concern), concern]),
);
const routineStepSet = new Set(routineStepOptions);
const skinTypeSet = new Set(skinTypeOptions.filter(type => type !== 'Not sure'));
const skincareGoalSet = new Set(skincareGoalOptions);
const acneEstimateLabels = new Map([
  [1, 'Mild acne estimate'],
  [2, 'Moderate acne estimate'],
  [3, 'Severe acne estimate'],
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeLabel(value) {
  return value.toLocaleLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}

function parseStringList(value, allowed, label, maximum) {
  if (!Array.isArray(value) || value.length > maximum ||
      !value.every(item => typeof item === 'string' && allowed.has(item))) {
    throw new ApiError(400, `Check your ${label}.`);
  }
  return [...new Set(value)];
}

function parseFreeTextList(value, label, maximum, itemLength) {
  if (!Array.isArray(value) || value.length > maximum ||
      !value.every(item => typeof item === 'string' && item.trim() && item.trim().length <= itemLength)) {
    throw new ApiError(400, `Check your ${label}.`);
  }
  return [...new Set(value.map(item => item.trim()))];
}

export function parseSkincareAssessment(value) {
  if (!isRecord(value) ||
      !skinTypeOptions.includes(value.skinType) ||
      !skincareGoalSet.has(value.goal) ||
      !sensitivityOptions.has(value.sensitivity) ||
      !routineOptions.has(value.currentRoutine) ||
      typeof value.useGlowScanReport !== 'boolean') {
    throw new ApiError(400, 'Your skincare answers are incomplete or invalid.');
  }

  const concerns = parseStringList(
    value.concerns,
    new Set(skinConcernOptions),
    'skin concerns',
    skinConcernOptions.length,
  );
  if (value.sensitiveIngredients !== undefined && !Array.isArray(value.sensitiveIngredients)) {
    throw new ApiError(400, 'Check your sensitive ingredients.');
  }
  const sensitiveIngredients = parseFreeTextList(
    value.sensitiveIngredients ?? [],
    'sensitive ingredients',
    20,
    120,
  );

  if (
      (value.sensitivity === 'yes' && !sensitiveIngredients.length) ||
      (value.sensitivity !== 'yes' && sensitiveIngredients.length)) {
    throw new ApiError(400, 'List the ingredients you are sensitive to, or update your sensitivity answer.');
  }

  if (value.useGlowScanReport) {
    if (typeof value.glowScanReportId !== 'string' || !reportIdPattern.test(value.glowScanReportId)) {
      throw new ApiError(400, 'Select a valid saved GlowScan report.');
    }
  } else if (value.glowScanReportId !== undefined && value.glowScanReportId !== null) {
    throw new ApiError(400, 'GlowScan report use must be explicitly permitted.');
  }

  return {
    skinType: value.skinType,
    concerns,
    goal: value.goal,
    sensitivity: value.sensitivity,
    sensitiveIngredients,
    currentRoutine: value.currentRoutine,
    useGlowScanReport: value.useGlowScanReport,
    ...(value.useGlowScanReport ? { glowScanReportId: value.glowScanReportId } : {}),
  };
}

function normalizeStoredList(value, allowed) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item && (!allowed || allowed.has(item))))];
}

function httpsUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeProduct(product) {
  if (!isRecord(product) ||
      typeof product.id !== 'string' || !product.id ||
      typeof product.name !== 'string' || !product.name.trim() ||
      product.active !== true ||
      !Number.isSafeInteger(product.pricePaise) || product.pricePaise < 0 ||
      !Number.isSafeInteger(product.stock) || product.stock < 0 ||
      !httpsUrl(product.imageUrl) ||
      !routineStepSet.has(product.routineStep) ||
      product.routineStep === 'other') {
    return null;
  }

  return {
    id: product.id,
    name: product.name.trim(),
    pricePaise: product.pricePaise,
    price: product.pricePaise / 100,
    stock: product.stock,
    description: typeof product.description === 'string' ? product.description.trim() : '',
    image_url: product.imageUrl,
    category_id: typeof product.categoryId === 'string' ? product.categoryId : null,
    routine_step: product.routineStep,
    ingredients: normalizeStoredList(product.ingredients),
    skin_types: normalizeStoredList(product.skinTypes, skinTypeSet),
    skin_concerns: normalizeStoredList(product.skinConcerns, new Set(skinConcernOptions)),
    directions: typeof product.directions === 'string' ? product.directions.trim() : '',
    cautions: normalizeStoredList(product.cautions),
    avoid_with_ingredients: normalizeStoredList(product.avoidWithIngredients),
  };
}

function normalizeIngredient(value) {
  return normalizeLabel(value);
}

function reportContext(report) {
  if (!isRecord(report)) return { skinType: null, concerns: [], modelEstimates: [] };
  const reportSkinType = typeof report.skinType === 'string'
    ? [...skinTypeSet].find(type => normalizeLabel(type) === normalizeLabel(report.skinType))
    : null;
  const concerns = Array.isArray(report.concerns)
    ? report.concerns
      .filter(item => typeof item === 'string')
      .map(item => concernByNormalizedLabel.get(normalizeLabel(item)))
      .filter(Boolean)
    : [];
  const acne = report.predictions?.acne;
  const modelEstimates = isRecord(acne) && acneEstimateLabels.get(acne.classId) === acne.label
    ? ['Acne and pimples']
    : [];
  return {
    skinType: reportSkinType ?? null,
    concerns: [...new Set(concerns)],
    modelEstimates,
  };
}

function productReasons(product, skinType, concerns, goalConcerns, modelEstimates) {
  const reasons = [];
  if (skinType && product.skin_types.includes(skinType)) {
    reasons.push(`Listed as suitable for ${skinType.toLowerCase()} skin.`);
  }
  for (const concern of concerns) {
    if (product.skin_concerns.includes(concern)) reasons.push(`Matches your stated concern: ${concern.toLowerCase()}.`);
  }
  for (const concern of goalConcerns) {
    if (!concerns.includes(concern) && product.skin_concerns.includes(concern)) {
      reasons.push(`Its listed suitability aligns with your ${concern.toLowerCase()} goal.`);
    }
  }
  for (const concern of modelEstimates) {
    if (!concerns.includes(concern) && !goalConcerns.includes(concern) &&
        product.skin_concerns.includes(concern)) {
      reasons.push('Its listed suitability aligns with an acne estimate in your GlowScan report; this is not a diagnosis.');
    }
  }
  return reasons;
}

function conflictsWith(product, selected) {
  const ingredients = new Set(product.ingredients.map(normalizeIngredient));
  const avoid = new Set(product.avoid_with_ingredients.map(normalizeIngredient));
  return selected.some(other => {
    const otherIngredients = new Set(other.ingredients.map(normalizeIngredient));
    const otherAvoid = new Set(other.avoid_with_ingredients.map(normalizeIngredient));
    return [...avoid].some(item => otherIngredients.has(item)) ||
      [...otherAvoid].some(item => ingredients.has(item));
  });
}

function chooseRoutine(products, steps, skinType, concerns, goalConcerns, modelEstimates, sensitivity, sensitiveIngredients) {
  const selected = [];
  const normalizedSensitivity = new Set(sensitiveIngredients.map(normalizeIngredient));

  for (const step of steps) {
    const candidates = products
      .filter(product => product.routine_step === step)
      .filter(product => !(sensitivity === 'yes' &&
        (!product.ingredients.length ||
          product.ingredients.some(item => normalizedSensitivity.has(normalizeIngredient(item))))))
      .map(product => ({
        product,
        reasons: productReasons(product, skinType, concerns, goalConcerns, modelEstimates),
      }))
      .map(candidate => ({
        ...candidate,
        reasons: candidate.reasons.length
          ? candidate.reasons
          : !candidate.product.skin_types.length && !candidate.product.skin_concerns.length
            ? [`The catalogue lists this as a ${step}; suitability for your skin profile is not specified.`]
            : [],
      }))
      .filter(candidate => candidate.reasons.length)
      .sort((left, right) =>
        right.reasons.length - left.reasons.length ||
        left.product.name.localeCompare(right.product.name) ||
        left.product.id.localeCompare(right.product.id),
      );

    const match = candidates.find(candidate => candidate.product.stock > 0 && !conflictsWith(candidate.product, selected)) ??
      candidates.find(candidate => candidate.product.stock === 0 && !conflictsWith(candidate.product, selected));
    if (match) {
      selected.push(match.product);
      selected[selected.length - 1] = {
        ...match.product,
        reasons: match.product.stock > 0
          ? match.reasons
          : [...match.reasons, 'Currently out of stock; shown as a catalogue option only.'],
      };
    }
  }

  return selected;
}

export function buildSkincareRecommendations(assessment, products, glowScanReport = null) {
  const savedReport = assessment.useGlowScanReport
    ? reportContext(glowScanReport)
    : { skinType: null, concerns: [], modelEstimates: [] };
  const skinType = assessment.skinType === 'Not sure' ? savedReport.skinType : assessment.skinType;
  const concerns = [...new Set([...assessment.concerns, ...savedReport.concerns])];
  const goalMatches = goalConcerns.get(assessment.goal) ?? [];
  const eligibleProducts = products.map(normalizeProduct).filter(Boolean);
  const safetyNotes = [
    'This is general product information, not a medical diagnosis or a guarantee of results.',
    'Follow the product label and introduce new products one at a time. If you have severe irritation, an allergic reaction, or persistent skin problems, consult a qualified dermatologist.',
    'Ingredient and compatibility checks rely on information recorded in the product catalogue; verify the package label for alternate ingredient names or unlisted interactions.',
  ];

  if (assessment.sensitivity === 'not_sure') {
    safetyNotes.push('Ingredient information may be incomplete; check the package label and consider a patch test before use.');
  }
  if (assessment.sensitivity === 'yes') {
    safetyNotes.push('Products with an exact match to your listed sensitive ingredients were excluded when ingredient details were available.');
  }
  if (assessment.useGlowScanReport) {
    safetyNotes.push('GlowScan predictions are estimates and are not used to diagnose skin conditions.');
  }
  const morning = chooseRoutine(
    eligibleProducts,
    ['cleanser', 'serum', 'moisturizer', 'sunscreen'],
    skinType,
    concerns,
    goalMatches,
    savedReport.modelEstimates,
    assessment.sensitivity,
    assessment.sensitiveIngredients,
  );
  const night = chooseRoutine(
    eligibleProducts,
    ['cleanser', 'treatment', 'moisturizer'],
    skinType,
    concerns,
    goalMatches,
    savedReport.modelEstimates,
    assessment.sensitivity,
    assessment.sensitiveIngredients,
  );

  if ([...morning, ...night].some(product => product.stock === 0)) {
    safetyNotes.push('Out-of-stock catalogue options are shown only for reference and cannot be purchased until inventory is replenished.');
  }

  return {
    usedGlowScanReport: assessment.useGlowScanReport && Boolean(glowScanReport),
    morning,
    night,
    safetyNotes,
  };
}

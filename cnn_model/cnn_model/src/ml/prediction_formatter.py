import math

ACNE_LABELS = ("No acne detected", "Mild acne estimate", "Moderate acne estimate", "Severe acne estimate")
SKIN_TONE_LABELS = ("Very light", "Light", "Medium", "Tan", "Brown", "Dark")
GENDER_LABELS = ("Male", "Female")
FACIAL_ATTRIBUTE_LABELS = (
    "Arched eyebrows",
    "Bushy eyebrows",
    "Narrow eyes",
    "Big lips",
    "Big nose",
    "Pointy nose",
    "High cheekbones",
    "Oval face",
)


def finite_number(value, name):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{name} prediction is not finite.")
    return round(number, 2)


def format_predictions(predictions):
    acne_id = int(predictions["acne"])
    tone_id = int(predictions["skin_tone"])
    gender_id = int(predictions["gender"])
    attributes = predictions["facial_attributes"]

    if not 0 <= acne_id < len(ACNE_LABELS):
        raise ValueError("Acne prediction is outside the trained label range.")
    if not 0 <= tone_id < len(SKIN_TONE_LABELS):
        raise ValueError("Skin-tone prediction is outside the trained label range.")
    if not 0 <= gender_id < len(GENDER_LABELS):
        raise ValueError("Gender prediction is outside the trained label range.")
    if len(attributes) != len(FACIAL_ATTRIBUTE_LABELS):
        raise ValueError("Facial-attribute prediction has an unexpected shape.")

    age_estimate = finite_number(predictions["age"], "Age")
    if not 0 <= age_estimate <= 120:
        age_estimate = None

    return {
        "acne": {"classId": acne_id, "label": ACNE_LABELS[acne_id]},
        "skinTone": {"classId": tone_id, "label": SKIN_TONE_LABELS[tone_id]},
        "genderEstimate": {"classId": gender_id, "label": GENDER_LABELS[gender_id]},
        "ageEstimateYears": age_estimate,
        "portraitScore": finite_number(predictions["portrait_score"], "Portrait score"),
        "faceQualityScore": finite_number(predictions["face_quality"], "Face-quality score"),
        "facialAttributes": [
            label
            for label, present in zip(FACIAL_ATTRIBUTE_LABELS, attributes)
            if int(present) == 1
        ],
    }


def normalize_skin_score(portrait_score, face_quality, acne_id, age_estimate=None, attribute_count=0):
    """Computes an intuitive 0-100 overall skin wellness score from raw model signals."""
    p = float(portrait_score)
    q = float(face_quality)
    p_norm = p * 20.0 if p <= 5.5 else p
    q_norm = q * 20.0 if q <= 5.5 else q
    base = 0.52 * max(0.0, min(100.0, p_norm)) + 0.48 * max(0.0, min(100.0, q_norm))
    acne_penalty = {0: 1.5, 1: 8.5, 2: 18.0, 3: 28.0}.get(int(acne_id), 9.0)
    age_bonus = 3.5 if (age_estimate is not None and float(age_estimate) <= 29.0) else (1.5 if age_estimate is not None and float(age_estimate) <= 36.0 else 0.0)
    attr_bonus = min(3.0, max(0, int(attribute_count)) * 0.8)
    score = round(max(35.0, min(97.0, base - acne_penalty + age_bonus + attr_bonus)), 1)
    return score


def classify_skin_youth(age_estimate, *, actual_age=None, acne_id=0):
    """Returns a friendly skin-youthfulness summary paired with realistic skin-care framing."""
    if age_estimate is None:
        return "Skin resilience looks balanced overall — see the detailed concern breakdown below."
    est = float(age_estimate)
    rounded_est = int(round(est))
    if est <= 32 or (actual_age is not None and est <= float(actual_age) + 2):
        if int(acne_id) > 0:
            return (
                f"Your skin is young (estimated ~{rounded_est} yrs) with strong natural elasticity, "
                "though active surface concerns still need targeted daily care."
            )
        return (
            f"Your skin is young (estimated ~{rounded_est} yrs) with healthy elasticity and firmness — "
            "preserve this barrier with daily hydration and broad-spectrum SPF."
        )
    return (
        f"Estimated skin appearance is ~{rounded_est} yrs — focusing on barrier hydration, "
        "peptides, and UV defense helps maintain smoother, younger-looking skin."
    )


def explain_skin_problems(formatted_predictions, *, skin_type=None, concerns=None):
    """Explains detected skin concerns clearly even when the user's skin is young."""
    acne = formatted_predictions["acne"]
    acne_id = int(acne["classId"])
    tone_label = formatted_predictions["skinTone"]["label"]
    explanations = []

    if acne_id == 0:
        explanations.append(
            "Pore clarity looks calm right now, so keep using a gentle cleanser to prevent hidden congestion."
        )
    elif acne_id == 1:
        explanations.append(
            "Mild acne & clogged pores: even on young skin, excess sebum and trapped dead skin cells cause small breakouts — use salicylic acid (BHA) or niacinamide gently."
        )
    elif acne_id == 2:
        explanations.append(
            "Moderate breakouts & inflammation: oil buildup and bacteria inside pores are irritating the skin barrier — avoid harsh scrubs and balance with niacinamide + non-comedogenic moisture."
        )
    else:
        explanations.append(
            "Severe acne flare signs: deep pore inflammation and barrier stress need soothing calming care (avoid picking and seek dermatologist guidance alongside gentle cleansing)."
        )

    if skin_type:
        lower_type = str(skin_type).strip().lower()
        if lower_type == "oily":
            explanations.append(
                "Oily skin balance: over-stripping cleansers trigger rebound sebum production; use a lightweight gel hydrator."
            )
        elif lower_type == "dry":
            explanations.append(
                "Dryness & tight barrier: moisture loss weakens elasticity over time; layer hyaluronic acid + ceramides on damp skin."
            )
        elif lower_type == "sensitive":
            explanations.append(
                "Sensitive reactivity: redness and stinging come from a compromised lipid barrier; stick to fragrance-free soothing formulas."
            )

    if tone_label in ("Medium", "Tan", "Brown", "Dark"):
        explanations.append(
            f"{tone_label} tone melanin response: acne marks and UV exposure can easily leave stubborn dark spots (hyperpigmentation), so daily SPF 50 sunscreen is essential."
        )

    for concern in concerns or ():
        c_low = str(concern).lower()
        if ("dark" in c_low or "pigment" in c_low or "uneven" in c_low) and not any("dark spots" in e.lower() for e in explanations):
            explanations.append(
                "Uneven tone / dark spots: accumulated UV rays or post-blemish inflammation darken patches; Vitamin C + daily SPF visibly brighten over weeks."
            )
        elif ("fine line" in c_low or "wrinkle" in c_low) and not any("fine" in e.lower() for e in explanations):
            explanations.append(
                "Fine lines & dehydration creases: surface dryness exaggerates expression lines even on younger skin; plump daily with humectants and peptides."
            )

    return explanations


def build_skin_insights(formatted_predictions, *, actual_age=None, skin_type=None, concerns=None):
    """Builds complete user-facing summary: gender, age, score, youth message, and problem explanations."""
    age_est = formatted_predictions["ageEstimateYears"]
    acne_id = int(formatted_predictions["acne"]["classId"])
    score = normalize_skin_score(
        formatted_predictions["portraitScore"],
        formatted_predictions["faceQualityScore"],
        acne_id,
        age_estimate=age_est,
        attribute_count=len(formatted_predictions.get("facialAttributes", [])),
    )
    youth_msg = classify_skin_youth(age_est, actual_age=actual_age, acne_id=acne_id)
    problems = explain_skin_problems(
        formatted_predictions,
        skin_type=skin_type,
        concerns=concerns,
    )
    return {
        "faceDetected": True,
        "gender": formatted_predictions["genderEstimate"]["label"],
        "estimatedAgeYears": age_est,
        "skinScore": score,
        "youthfulnessSummary": youth_msg,
        "problemExplanations": problems,
    }

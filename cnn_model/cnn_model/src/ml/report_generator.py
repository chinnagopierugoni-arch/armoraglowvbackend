from src.ml.prediction_formatter import classify_skin_youth, normalize_skin_score


class SkinReportGenerator:


    def generate(self, prediction):

        report = {}

        acne_map = {
            "No Acne": 0,
            "Mild Acne": 1,
            "Moderate Acne": 2,
            "Severe Acne": 3,
        }
        acne_id = acne_map.get(prediction.get("acne_level"), 1)
        skin_score = normalize_skin_score(
            prediction.get("portrait_score", 0),
            prediction.get("face_quality", 0),
            acne_id,
            age_estimate=prediction.get("estimated_age"),
        )
        youth_message = classify_skin_youth(
            prediction.get("estimated_age"),
            acne_id=acne_id,
        )

        # -------------------------
        # Summary
        # -------------------------

        report["summary"] = {

            "skin_tone":
            prediction["skin_tone"],

            "skin_type":
            "Unknown",

            "gender":
            prediction.get("gender", "Unknown"),

            "age":
            prediction["estimated_age"],

            "face_quality":
            prediction["face_quality"],

            "skin_score":
            skin_score,

            "youthfulness_message":
            youth_message,

        }

        # -------------------------
        # Issues & Plain Explanations
        # -------------------------

        issues = []
        problem_explanations = []

        if prediction["acne_level"] != "No Acne":
            issues.append(prediction["acne_level"])
            problem_explanations.append(
                f"{prediction['acne_level']} detected: excess oil and congested pores can trigger surface breakouts even when skin looks young."
            )
        else:
            problem_explanations.append(
                "Your skin looks clear of active acne — maintain gentle daily cleansing so pores stay unclogged."
            )

        if prediction["face_quality"] < 3:
            issues.append("Low facial quality score")
            problem_explanations.append(
                "Uneven lighting or mild skin texture variance was noticed — keep skin hydrated and wear daily SPF."
            )

        report["detected_issues"] = issues
        report["problem_explanations"] = problem_explanations



        # -------------------------
        # Positive features
        # -------------------------

        strengths = []


        if prediction["face_quality"] >= 3:

            strengths.append(
                "Good facial structure"
            )


        if len(
            prediction["facial_features"]
        ) > 4:

            strengths.append(
                "Strong facial feature profile"
            )


        report["strengths"] = strengths



        # -------------------------
        # Recommendations
        # -------------------------

        recommendations = []


        if prediction["acne_level"] == "No Acne":

            recommendations.append(
                "Maintain current skincare routine"
            )

        else:

            recommendations.append(
                "Use acne control ingredients like salicylic acid"
            )


        if prediction["skin_tone"] in [
            "Brown",
            "Dark"
        ]:

            recommendations.append(
                "Use SPF 50 sunscreen for pigmentation protection"
            )


        recommendations.append(
            "Keep skin hydrated and moisturized"
        )


        report["recommendations"] = recommendations



        return report
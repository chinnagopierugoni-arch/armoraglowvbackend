import math
import unittest

from src.ml.prediction_formatter import build_skin_insights, format_predictions
from src.ml.output_interpreter import OutputInterpreter
from src.ml.report_generator import SkinReportGenerator


class PredictionFormatterTests(unittest.TestCase):
    def setUp(self):
        self.predictions = {
            "acne": 2,
            "skin_tone": 0,
            "gender": 1,
            "age": 31.276,
            "portrait_score": 2.5,
            "face_quality": 3.0,
            "facial_attributes": [1, 0, 0, 1, 0, 0, 1, 0],
        }

    def test_formats_all_model_outputs_and_zero_based_skin_tone(self):
        result = format_predictions(self.predictions)

        self.assertEqual(result["acne"]["label"], "Moderate acne estimate")
        self.assertEqual(result["skinTone"]["label"], "Very light")
        self.assertEqual(result["genderEstimate"]["label"], "Female")
        self.assertEqual(result["ageEstimateYears"], 31.28)
        self.assertEqual(
            result["facialAttributes"],
            ["Arched eyebrows", "Big lips", "High cheekbones"],
        )

    def test_rejects_non_finite_scores(self):
        self.predictions["age"] = math.nan

        with self.assertRaisesRegex(ValueError, "not finite"):
            format_predictions(self.predictions)

    def test_rejects_unknown_class_indexes(self):
        self.predictions["skin_tone"] = 6

        with self.assertRaisesRegex(ValueError, "label range"):
            format_predictions(self.predictions)

    def test_marks_out_of_range_age_as_unavailable(self):
        self.predictions["age"] = 132

        self.assertIsNone(format_predictions(self.predictions)["ageEstimateYears"])

    def test_builds_young_skin_message_with_problem_explanations_gender_age_and_score(self):
        self.predictions["age"] = 23.4
        self.predictions["gender"] = 0
        self.predictions["portrait_score"] = 4.4
        self.predictions["face_quality"] = 4.2
        self.predictions["acne"] = 1
        formatted = format_predictions(self.predictions)
        insights = build_skin_insights(formatted, actual_age=25, skin_type="Oily")

        self.assertEqual(insights["gender"], "Male")
        self.assertEqual(insights["estimatedAgeYears"], 23.4)
        self.assertGreater(insights["skinScore"], 75)
        self.assertIn("Your skin is young", insights["youthfulnessSummary"])
        self.assertTrue(any("Mild acne" in msg for msg in insights["problemExplanations"]))
        self.assertTrue(any("Oily skin balance" in msg for msg in insights["problemExplanations"]))

    def test_interpreter_supports_zero_based_skin_tone_and_report_insights(self):
        interpreted = OutputInterpreter().interpret(self.predictions)
        self.assertEqual(interpreted["skin_tone"], "Very Light")
        report = SkinReportGenerator().generate(interpreted)
        self.assertEqual(report["summary"]["gender"], "Female")
        self.assertIn("skin_score", report["summary"])
        self.assertIn("youthfulness_message", report["summary"])
        self.assertTrue(report["problem_explanations"])


if __name__ == "__main__":
    unittest.main()

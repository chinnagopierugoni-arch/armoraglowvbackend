import unittest

from PIL import Image

from src.ml.prediction_formatter import format_predictions
from src.predictors.cnn_predictor import CNNPredictor


class CheckpointSmokeTests(unittest.TestCase):
    def test_all_seven_checkpoints_load_and_predict(self):
        predictor = CNNPredictor(device="cpu")
        self.assertEqual(
            set(predictor.models),
            {"portrait", "acne", "skin_tone", "gender", "face_quality", "age", "facial_attributes"},
        )

        predictions = format_predictions(
            predictor.predict_image(Image.new("RGB", (640, 480), (127, 127, 127)))
        )
        self.assertEqual(
            set(predictions),
            {
                "acne",
                "skinTone",
                "genderEstimate",
                "ageEstimateYears",
                "portraitScore",
                "faceQualityScore",
                "facialAttributes",
            },
        )


if __name__ == "__main__":
    unittest.main()

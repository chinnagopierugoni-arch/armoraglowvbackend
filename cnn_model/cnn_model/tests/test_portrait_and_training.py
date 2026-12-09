import csv
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from src.data.portrait_preprocess import (
    NoFaceDetectedError,
    age_bucket,
    build_gender_csv_from_folders,
    compute_balanced_class_weights,
    crop_portrait_square,
    detect_face_in_image,
)


class PortraitPreprocessAndTrainingHelperTests(unittest.TestCase):
    def test_crop_portrait_square_respects_exif_orientation_and_aspect_ratio(self):
        # Create a 600x400 image tagged with EXIF Orientation=6 (90 deg CW -> 400x600 upright).
        img = Image.new("RGB", (600, 400), (210, 175, 150))
        exif = img.getexif()
        exif[274] = 6  # Orientation: Rotate 90 CW

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "selfie.jpg"
            img.save(path, exif=exif)
            with Image.open(path) as loaded:
                cropped = crop_portrait_square(loaded, use_face_detector=False)

        self.assertEqual(cropped.size, (400, 400))

    def test_compute_balanced_class_weights_boosts_underrepresented_classes(self):
        # Imbalanced: 90 samples in class 0, 10 samples in class 1.
        weights = compute_balanced_class_weights([0] * 90 + [1] * 10, num_classes=2, power=0.5)
        self.assertEqual(len(weights), 2)
        self.assertGreater(weights[1], weights[0])
        self.assertAlmostEqual(weights[1] / weights[0], 3.0, places=3)

    def test_build_gender_csv_from_folders_maps_male_0_and_female_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            male_dir = root / "male"
            female_dir = root / "female"
            male_dir.mkdir()
            female_dir.mkdir()

            Image.new("RGB", (64, 64), (100, 120, 140)).save(male_dir / "m1.jpg")
            Image.new("RGB", (64, 64), (150, 110, 120)).save(female_dir / "f1.png")
            Image.new("RGB", (64, 64), (160, 120, 130)).save(female_dir / "f2.webp")

            out_csv = root / "gender.csv"
            count = build_gender_csv_from_folders(male_dir, female_dir, out_csv)
            self.assertEqual(count, 3)

            with out_csv.open("r", encoding="utf-8") as handle:
                rows = list(csv.DictReader(handle))

            self.assertEqual(len(rows), 3)
            self.assertEqual([int(r["gender"]) for r in rows], [0, 1, 1])

    def test_age_bucket_groups_ages_monotonically(self):
        self.assertEqual(age_bucket(14), 0)
        self.assertEqual(age_bucket(22), 1)
        self.assertEqual(age_bucket(30), 2)
        self.assertEqual(age_bucket(42), 3)
        self.assertEqual(age_bucket(55), 4)
        self.assertEqual(age_bucket(70), 5)

    def test_detect_face_rejects_uniform_wall_and_accepts_synthetic_portrait(self):
        blank_wall = Image.new("RGB", (240, 240), (220, 220, 220))
        res_blank = detect_face_in_image(blank_wall)
        self.assertFalse(res_blank["face_detected"])
        with self.assertRaises(NoFaceDetectedError):
            crop_portrait_square(blank_wall, use_face_detector=False, require_face=True)

        # Construct a balanced organic skin-tone portrait composition with facial contrast.
        portrait = Image.new("RGB", (128, 128), (45, 55, 70))
        px = portrait.load()
        for y in range(20, 108):
            for x in range(28, 100):
                px[x, y] = (198, 145, 118)
        for ey in range(44, 52):
            for ex in (46, 47, 48, 49, 78, 79, 80, 81):
                px[ex, ey] = (50, 38, 32)
        for mx in range(54, 74):
            px[mx, 84] = (165, 92, 85)
        res_face = detect_face_in_image(portrait)
        self.assertTrue(res_face["face_detected"])
        self.assertEqual(res_face["reason"], "Face detected — OK.")


if __name__ == "__main__":
    unittest.main()

import csv
import math
from pathlib import Path
from typing import Iterable, Sequence

from PIL import Image, ImageOps

SUPPORTED_IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


class NoFaceDetectedError(ValueError):
    """Raised when an input photo does not appear to contain a clear human face."""


def _detect_face_box_cv2(image: Image.Image):
    """Best-effort OpenCV Haar face detection across frontal + profile cascades."""
    try:
        import cv2
        import numpy as np
    except Exception:
        return None

    cascade_root = getattr(getattr(cv2, "data", None), "haarcascades", None)
    if not cascade_root:
        return None

    rgb = np.asarray(image)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    gray = cv2.equalizeHist(gray)
    candidates = []
    for cascade_name in (
        "haarcascade_frontalface_default.xml",
        "haarcascade_frontalface_alt2.xml",
        "haarcascade_profileface.xml",
    ):
        cascade_path = Path(cascade_root) / cascade_name
        if not cascade_path.exists():
            continue
        detector = cv2.CascadeClassifier(str(cascade_path))
        if detector.empty():
            continue
        faces = detector.detectMultiScale(
            gray,
            scaleFactor=1.08,
            minNeighbors=5,
            minSize=(48, 48),
        )
        for box in faces:
            candidates.append(tuple(int(v) for v in box))
        if candidates:
            break

    if not candidates:
        return None

    # Pick the largest detected face (dominant subject in selfie).
    return max(candidates, key=lambda box: box[2] * box[3])


def _cv2_available() -> bool:
    try:
        import cv2  # noqa: F401
        return True
    except Exception:
        return False


def _detect_face_heuristic_pil(image: Image.Image, min_area_ratio: float = 0.025) -> dict:
    """
    Lightweight pure-PIL structural portrait validator used when OpenCV is unavailable.
    Rejects blank, solid-color, overly dark/bright, or flat graphic images while
    accepting organic portrait compositions.
    """
    small = image.convert("RGB").resize((64, 64), Image.Resampling.BILINEAR)
    pixels = list(small.get_flattened_data()) if hasattr(small, "get_flattened_data") else list(small.getdata())
    lums = [0.299 * r + 0.587 * g + 0.114 * b for r, g, b in pixels]
    mean_lum = sum(lums) / len(lums)
    lum_var = sum((v - mean_lum) ** 2 for v in lums) / len(lums)
    lum_std = math.sqrt(lum_var)

    if lum_std < 9.0 or mean_lum < 18.0 or mean_lum > 246.0:
        return {
            "face_detected": False,
            "box": None,
            "method": "pil_heuristic",
            "confidence": 0.0,
            "reason": "It is not a face. No clear human face or natural lighting variation was detected.",
        }

    skin_hits = 0
    center_total = 0
    sym_diffs = []
    for y in range(12, 52):
        for x in range(16, 48):
            center_total += 1
            r, g, b = pixels[y * 64 + x]
            # Broad skin/warm portrait chromatic envelope covering Fitzpatrick I..VI.
            cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b
            cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b
            is_skin_chroma = (72.0 <= cb <= 135.0) and (128.0 <= cr <= 182.0) and r >= b * 0.85
            if is_skin_chroma and (25 <= max(r, g, b) <= 252):
                skin_hits += 1
            if x < 32:
                mx = 63 - x
                mr, mg, mb = pixels[y * 64 + mx]
                l1 = 0.299 * r + 0.587 * g + 0.114 * b
                l2 = 0.299 * mr + 0.587 * mg + 0.114 * mb
                sym_diffs.append(abs(l1 - l2))

    skin_ratio = skin_hits / max(1, center_total)
    sym_error = sum(sym_diffs) / max(1, len(sym_diffs))
    if skin_ratio < max(0.08, min_area_ratio * 2.5) or sym_error > 68.0:
        return {
            "face_detected": False,
            "box": None,
            "method": "pil_heuristic",
            "confidence": round(skin_ratio, 3),
            "reason": "It is not a face. Please upload a clear front-facing photo of your face.",
        }

    w, h = image.size
    side = min(w, h)
    box = ((w - side) // 2, max(0, (h - side) // 3), side, side)
    return {
        "face_detected": True,
        "box": box,
        "method": "pil_heuristic",
        "confidence": round(min(0.95, 0.45 + skin_ratio * 0.6), 3),
        "reason": "Face detected — OK.",
    }


def detect_face_in_image(
    image: Image.Image,
    *,
    min_area_ratio: float = 0.025,
) -> dict:
    """Checks whether `image` contains a clear human face and returns bounding info."""
    oriented = ImageOps.exif_transpose(image).convert("RGB")
    width, height = oriented.size
    if width <= 0 or height <= 0:
        raise NoFaceDetectedError("Image has invalid dimensions.")

    if _cv2_available():
        box = _detect_face_box_cv2(oriented)
        if box is None:
            return {
                "face_detected": False,
                "box": None,
                "method": "opencv_haar",
                "confidence": 0.0,
                "reason": "It is not a face. No human face was detected in the photo.",
            }
        area_ratio = (box[2] * box[3]) / float(width * height)
        if area_ratio < min_area_ratio:
            return {
                "face_detected": False,
                "box": None,
                "method": "opencv_haar",
                "confidence": 0.1,
                "reason": "It is not a face (or face is too far away). Please move closer and frame your face clearly.",
            }
        return {
            "face_detected": True,
            "box": box,
            "method": "opencv_haar",
            "confidence": round(min(0.99, 0.70 + min(0.29, area_ratio)), 3),
            "reason": "Face detected — OK.",
        }

    return _detect_face_heuristic_pil(oriented, min_area_ratio=min_area_ratio)


def crop_portrait_square(
    image: Image.Image,
    *,
    use_face_detector: bool = True,
    face_margin: float = 0.35,
    require_face: bool = False,
) -> Image.Image:
    """
    Applies EXIF orientation and returns an aspect-preserving square portrait crop.

    Prevents mobile camera rotation errors (EXIF tags 6/8) and stops rectangular
    selfies from being squashed when resized to 224x224.
    When `require_face=True`, raises `NoFaceDetectedError` if no human face is found.
    """
    oriented = ImageOps.exif_transpose(image).convert("RGB")
    width, height = oriented.size
    if width <= 0 or height <= 0:
        raise ValueError("Image has non-positive dimensions.")

    if require_face:
        detection = detect_face_in_image(oriented)
        if not detection["face_detected"]:
            raise NoFaceDetectedError(detection["reason"])
        box = detection["box"]
    elif use_face_detector:
        box = _detect_face_box_cv2(oriented)
    else:
        box = None

    if box is not None:
        x, y, bw, bh = [int(v) for v in box]
        side = int(round(max(bw, bh) * (1.0 + face_margin * 2.0)))
        side = max(side, min(width, height) // 2)
        side = min(side, width, height)
        cx = x + bw // 2
        cy = y + bh // 2
        left = max(0, min(cx - side // 2, width - side))
        top = max(0, min(cy - side // 2, height - side))
        return oriented.crop((left, top, left + side, top + side))

    side = min(width, height)
    left = (width - side) // 2
    # Faces in vertical portraits usually sit slightly above vertical center (~44%).
    top = int(round((height - side) * 0.40)) if height > width else (height - side) // 2
    top = max(0, min(top, height - side))
    return oriented.crop((left, top, left + side, top + side))


def compute_balanced_class_weights(
    labels: Iterable[int],
    num_classes: int,
    *,
    power: float = 0.5,
) -> list[float]:
    """
    Computes smoothed inverse-frequency class weights normalized to mean 1.0.

    `power=0.5` mitigates severe imbalance (e.g. Fitzpatrick skin tones 1..6 or
    skewed male/female counts) without overfitting to ultra-rare classes.
    """
    if num_classes <= 0:
        raise ValueError("num_classes must be positive.")

    counts = [0] * num_classes
    for label in labels:
        idx = int(label)
        if 0 <= idx < num_classes:
            counts[idx] += 1

    present = [c for c in counts if c > 0]
    if not present:
        return [1.0] * num_classes

    total = sum(counts)
    raw_weights = []
    for count in counts:
        if count == 0:
            raw_weights.append(0.0)
        else:
            raw_weights.append((total / (num_classes * count)) ** power)

    active_weights = [w for w in raw_weights if w > 0]
    mean_weight = sum(active_weights) / len(active_weights)
    return [round(w / mean_weight, 6) if w > 0 else 0.0 for w in raw_weights]


def collect_folder_images(folder: Path) -> list[Path]:
    if not folder.exists():
        return []
    return sorted(
        path
        for path in folder.rglob("*")
        if path.is_file() and path.suffix.lower() in SUPPORTED_IMAGE_EXTENSIONS
    )


def build_gender_csv_from_folders(
    male_dir: Path,
    female_dir: Path,
    output_csv: Path,
) -> int:
    """Builds a gender metadata CSV (`0=Male`, `1=Female`) from two photo folders."""
    rows: list[dict[str, str | int]] = []
    for label, folder in ((0, male_dir), (1, female_dir)):
        for img_path in collect_folder_images(folder):
            rows.append(
                {
                    "image_id": f"{'m' if label == 0 else 'f'}_{img_path.stem}",
                    "image_path": str(img_path.resolve()),
                    "gender": label,
                }
            )

    if not rows:
        raise ValueError("No valid images found in male/female directories.")

    output_csv.parent.mkdir(parents=True, exist_ok=True)
    with output_csv.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=["image_id", "image_path", "gender"])
        writer.writeheader()
        writer.writerows(rows)

    return len(rows)


def age_bucket(age: float) -> int:
    """Coarse age bracket index for stratified validation splitting & sampling."""
    if age < 18:
        return 0
    if age < 26:
        return 1
    if age < 36:
        return 2
    if age < 46:
        return 3
    if age < 60:
        return 4
    return 5

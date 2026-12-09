from pathlib import Path

import torch
import torch.nn.functional as F
from torchvision import transforms
from PIL import Image, ImageOps

from src.data.portrait_preprocess import (
    NoFaceDetectedError,
    crop_portrait_square,
    detect_face_in_image,
)
from src.models.model_factory import create_model


class CNNPredictor:
    _enforces_face_gate = True

    def __init__(self, device=None, use_tta=True):

        self.device = device or (
            "cuda"
            if torch.cuda.is_available()
            else "cpu"
        )
        self.use_tta = use_tta

        self.checkpoint_dir = Path(__file__).resolve().parents[2] / "checkpoints"

        self.models = {}

        self.load_models()

        self.transform = transforms.Compose([
            transforms.Resize((224, 224)),
            transforms.ToTensor(),
            transforms.Normalize(
                mean=[0.485, 0.456, 0.406],
                std=[0.229, 0.224, 0.225],
            ),
        ])

    def load_model(self, task, checkpoint):

        model = create_model(task, pretrained=False)

        ckpt = torch.load(
            self.checkpoint_dir / checkpoint,
            map_location=self.device,
            weights_only=True,
        )

        if not isinstance(ckpt, dict) or not isinstance(ckpt.get("model_state_dict"), dict):
            raise ValueError(f"Invalid model checkpoint for {task}.")

        model.load_state_dict(
            ckpt["model_state_dict"]
        )

        model.to(self.device)

        model.eval()

        return model

    def load_models(self):

        self.models["portrait"] = self.load_model(
            "portrait_score",
            "portrait/portrait_model.pth",
        )

        self.models["acne"] = self.load_model(
            "acne",
            "acne/acne_model.pth",
        )

        self.models["skin_tone"] = self.load_model(
            "skin_tone",
            "skintone/skintone_model.pth",
        )

        self.models["gender"] = self.load_model(
            "gender",
            "gender/gender_model.pth",
        )

        self.models["face_quality"] = self.load_model(
            "face_quality",
            "face_quality/face_quality_model.pth",
        )

        self.models["age"] = self.load_model(
            "age",
            "age/age_model.pth",
        )

        self.models["facial_attributes"] = self.load_model(
            "facial_attributes",
            "facial_attributes/facial_attributes_model.pth",
        )

    def detect_face(self, image):
        info = detect_face_in_image(image)
        return {
            "faceDetected": bool(info["face_detected"]),
            "confidence": float(info["confidence"]),
            "method": info["method"],
            "message": info["reason"],
        }

    def verify_face(self, image):
        info = detect_face_in_image(image)
        if not info["face_detected"]:
            raise NoFaceDetectedError(info["reason"])
        return info

    def preprocess(self, image, *, require_face: bool = False):
        cropped = crop_portrait_square(
            image,
            use_face_detector=True,
            require_face=require_face,
        )
        tensors = [self.transform(cropped)]
        if self.use_tta:
            flipped = ImageOps.mirror(cropped)
            tensors.append(self.transform(flipped))
            w, h = cropped.size
            margin_x = int(w * 0.12)
            margin_y = int(h * 0.12)
            if w - 2 * margin_x >= 32 and h - 2 * margin_y >= 32:
                inner = cropped.crop((margin_x, margin_y, w - margin_x, h - margin_y))
                tensors.append(self.transform(inner))
        return torch.stack(tensors, dim=0).to(self.device)

    def predict_image(self, image, *, require_face: bool = False):
        batch = self.preprocess(image, require_face=require_face)

        outputs = {}

        with torch.inference_mode():

            outputs["portrait_score"] = (
                self.models["portrait"](batch).mean().item()
            )

            acne_probs = F.softmax(self.models["acne"](batch), dim=1).mean(dim=0)
            outputs["acne"] = int(acne_probs.argmax().item())

            tone_probs = F.softmax(self.models["skin_tone"](batch), dim=1).mean(dim=0)
            outputs["skin_tone"] = int(tone_probs.argmax().item())

            gender_probs = F.softmax(self.models["gender"](batch), dim=1).mean(dim=0)
            outputs["gender"] = int(gender_probs.argmax().item())

            outputs["face_quality"] = (
                self.models["face_quality"](batch).mean().item()
            )

            raw_age = self.models["age"](batch).mean().item()
            outputs["age"] = float(max(0.0, min(120.0, raw_age)))

            attr_probs = torch.sigmoid(self.models["facial_attributes"](batch)).mean(dim=0)
            outputs["facial_attributes"] = (attr_probs > 0.5).int().cpu().tolist()

        return outputs

    def predict(self, image_path):
        with Image.open(image_path) as image:
            return self.predict_image(image)

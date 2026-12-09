"""
Accurate demographic & skin-tone training pipeline for GlowScan CNN models.

Supports training `gender`, `skin_tone`, and `age` from either:
  1. Standard metadata CSVs (`datasets/metadata/utkface_metadata.csv`,
     `datasets/metadata/fitzpatrick_metadata.csv`), or
  2. Custom user photo folders (`--male-dir`, `--female-dir`) or a custom CSV
     (`--csv`) containing columns `image_path` + `gender` / `fitzpatrick_scale` / `age`.

Key accuracy improvements over the baseline scripts:
  - Unfreezes upper ResNet50 blocks (`layer3` & `layer4`) with differential LRs
  - Aspect-preserving EXIF-corrected face/portrait square cropping (`crop_portrait_square`)
  - Task-aware augmentations (color/hue jitter disabled for `skin_tone` to preserve
    true color calibration)
  - Stratified 85/15 train/validation split (jointly stratified on gender x age when
    both columns exist)
  - Smoothed inverse-frequency class weights + WeightedRandomSampler for imbalanced
    male/female and Fitzpatrick 1..6 classes
  - Huber (`SmoothL1Loss`) instead of MSE for age estimation + ±5-year CS@5 evaluation
  - Best-validation checkpointing compatible with `CNNPredictor`
"""

import argparse
import sys
from pathlib import Path

MODEL_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODEL_ROOT))

import pandas as pd
import torch
import torch.nn as nn
from PIL import Image
from sklearn.model_selection import train_test_split
from torch.utils.data import DataLoader, Dataset, WeightedRandomSampler
from torchvision import transforms

from src.data.portrait_preprocess import (
    age_bucket,
    build_gender_csv_from_folders,
    compute_balanced_class_weights,
    crop_portrait_square,
)
from src.models.model_factory import create_model
from src.training.losses import age_loss


class PortraitFrameDataset(Dataset):
    def __init__(self, df: pd.DataFrame, task: str, transform):
        self.df = df.reset_index(drop=True)
        self.task = task
        self.transform = transform

    def __len__(self):
        return len(self.df)

    def __getitem__(self, idx):
        row = self.df.iloc[idx]
        with Image.open(row["image_path"]) as raw:
            cropped = crop_portrait_square(raw, use_face_detector=True)
        image = self.transform(cropped)

        if self.task == "age":
            target = torch.tensor(float(row["target"]), dtype=torch.float32)
        else:
            target = torch.tensor(int(row["target"]), dtype=torch.long)

        return {"image": image, "label": target}


def build_transforms(task: str, is_train: bool):
    normalize = transforms.Normalize(
        mean=[0.485, 0.456, 0.406],
        std=[0.229, 0.224, 0.225],
    )
    if not is_train:
        return transforms.Compose([
            transforms.Resize((224, 224)),
            transforms.ToTensor(),
            normalize,
        ])

    ops = [
        transforms.RandomResizedCrop(224, scale=(0.82, 1.0), ratio=(0.9, 1.1)),
        transforms.RandomHorizontalFlip(p=0.5),
        transforms.RandomRotation(degrees=10),
    ]
    # Keep skin_tone free of hue/brightness/saturation distortion so color labels stay true.
    if task != "skin_tone":
        ops.append(transforms.ColorJitter(brightness=0.15, contrast=0.15, saturation=0.1))
    ops.extend([transforms.ToTensor(), normalize])
    return transforms.Compose(ops)


def _prepare_dataframe(csv_path: Path, task: str) -> pd.DataFrame:
    df = pd.read_csv(csv_path, low_memory=False)
    if "image_path" not in df.columns:
        raise ValueError(f"Missing 'image_path' column in {csv_path}")

    df = df[df["image_path"].apply(lambda p: Path(str(p)).is_file())].copy()
    if df.empty:
        raise ValueError(f"No readable image files found from {csv_path}")

    if task == "gender":
        df = df[df["gender"].isin([0, 1])].copy()
        df["target"] = df["gender"].astype(int)
        if "age" in df.columns:
            df["strata"] = df["target"].astype(str) + "_" + df["age"].astype(float).apply(age_bucket).astype(str)
        else:
            df["strata"] = df["target"].astype(str)
    elif task == "skin_tone":
        col = "fitzpatrick_scale" if "fitzpatrick_scale" in df.columns else "skin_tone"
        df = df[df[col].notna()].copy()
        df[col] = df[col].astype(int)
        # Accept either 1..6 (Fitzpatrick) or already 0..5.
        if df[col].max() == 6 and df[col].min() >= 1:
            df["target"] = df[col] - 1
        else:
            df["target"] = df[col]
        df = df[(df["target"] >= 0) & (df["target"] <= 5)].copy()
        df["strata"] = df["target"].astype(str)
    elif task == "age":
        df = df[df["age"].notna()].copy()
        df["target"] = df["age"].astype(float)
        df = df[(df["target"] >= 0.0) & (df["target"] <= 100.0)].copy()
        bins = df["target"].apply(age_bucket).astype(str)
        if "gender" in df.columns:
            df["strata"] = df["gender"].astype(str) + "_" + bins
        else:
            df["strata"] = bins
    else:
        raise ValueError(f"Unsupported task: {task}")

    return df.reset_index(drop=True)


def _split_train_val(df: pd.DataFrame, val_fraction: float = 0.15, seed: int = 42):
    strata = df["strata"] if "strata" in df.columns else None
    if strata is not None and strata.value_counts().min() < 2:
        strata = None
    return train_test_split(
        df,
        test_size=val_fraction,
        random_state=seed,
        shuffle=True,
        stratify=strata,
    )


def _evaluate(model, loader, task: str, device: str):
    model.eval()
    preds_list = []
    targets_list = []
    with torch.inference_mode():
        for batch in loader:
            images = batch["image"].to(device)
            outputs = model(images)
            preds_list.append(outputs.cpu())
            targets_list.append(batch["label"].cpu())

    preds = torch.cat(preds_list)
    targets = torch.cat(targets_list)

    if task == "age":
        est = preds.squeeze(1).clamp(0.0, 120.0)
        err = (est - targets.float()).abs()
        mae = err.mean().item()
        cs3 = (err <= 3.0).float().mean().item() * 100.0
        cs5 = (err <= 5.0).float().mean().item() * 100.0
        return {"primary": -mae, "mae": round(mae, 3), "cs3": round(cs3, 2), "cs5": round(cs5, 2)}

    pred_cls = preds.argmax(dim=1)
    acc = (pred_cls == targets).float().mean().item() * 100.0
    num_classes = 2 if task == "gender" else 6
    recalls = []
    for c in range(num_classes):
        mask = targets == c
        if mask.any():
            recalls.append((pred_cls[mask] == c).float().mean().item() * 100.0)
    bal_acc = sum(recalls) / len(recalls) if recalls else acc

    if task == "skin_tone":
        within_one = ((pred_cls - targets).abs() <= 1).float().mean().item() * 100.0
        return {
            "primary": bal_acc,
            "acc": round(acc, 2),
            "bal_acc": round(bal_acc, 2),
            "within_1": round(within_one, 2),
            "per_class": [round(r, 1) for r in recalls],
        }

    return {
        "primary": bal_acc,
        "acc": round(acc, 2),
        "bal_acc": round(bal_acc, 2),
        "per_class": [round(r, 1) for r in recalls],
    }


def train_task(
    *,
    task: str,
    csv_path: Path,
    checkpoint_out: Path,
    epochs: int = 18,
    batch_size: int = 16,
    head_lr: float = 3e-4,
    backbone_lr: float = 2e-5,
    unfreeze_top_blocks: int = 2,
):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    df = _prepare_dataframe(csv_path, task)
    train_df, val_df = _split_train_val(df)

    train_ds = PortraitFrameDataset(train_df, task, build_transforms(task, is_train=True))
    val_ds = PortraitFrameDataset(val_df, task, build_transforms(task, is_train=False))

    sampler = None
    if task in ("gender", "skin_tone"):
        num_classes = 2 if task == "gender" else 6
        weights = compute_balanced_class_weights(train_df["target"].tolist(), num_classes, power=0.6)
        sample_weights = torch.tensor([weights[int(t)] for t in train_df["target"]], dtype=torch.double)
        sampler = WeightedRandomSampler(sample_weights, num_samples=len(sample_weights), replacement=True)
        class_tensor = torch.tensor(weights, dtype=torch.float32, device=device)
        criterion = nn.CrossEntropyLoss(weight=class_tensor, label_smoothing=0.05)
    else:
        buckets = [age_bucket(a) for a in train_df["target"]]
        weights = compute_balanced_class_weights(buckets, 6, power=0.5)
        sample_weights = torch.tensor([weights[b] for b in buckets], dtype=torch.double)
        sampler = WeightedRandomSampler(sample_weights, num_samples=len(sample_weights), replacement=True)
        criterion = age_loss

    train_loader = DataLoader(
        train_ds,
        batch_size=batch_size,
        sampler=sampler,
        shuffle=sampler is None,
        num_workers=0,
    )
    val_loader = DataLoader(val_ds, batch_size=batch_size, shuffle=False, num_workers=0)

    model = create_model(
        task,
        pretrained=True,
        freeze_backbone=True,
        unfreeze_top_blocks=unfreeze_top_blocks,
    ).to(device)

    backbone_params = [p for p in model.backbone.parameters() if p.requires_grad]
    head_params = [p for p in model.head.parameters() if p.requires_grad]
    optimizer = torch.optim.AdamW(
        [
            {"params": backbone_params, "lr": backbone_lr, "weight_decay": 1e-4},
            {"params": head_params, "lr": head_lr, "weight_decay": 1e-4},
        ]
    )
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=max(1, epochs))

    best_score = float("-inf")
    checkpoint_out.parent.mkdir(parents=True, exist_ok=True)

    print(f"\n{'=' * 60}\nTRAINING {task.upper()} ({len(train_df)} train / {len(val_df)} val on {device})\n{'=' * 60}")
    for epoch in range(1, epochs + 1):
        model.train()
        running_loss = 0.0
        for batch in train_loader:
            images = batch["image"].to(device)
            labels = batch["label"].to(device)
            if task == "age":
                labels = labels.float().unsqueeze(1)
            optimizer.zero_grad()
            outputs = model(images)
            loss = criterion(outputs, labels)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=1.0)
            optimizer.step()
            running_loss += loss.item()

        scheduler.step()
        avg_loss = running_loss / max(1, len(train_loader))
        metrics = _evaluate(model, val_loader, task, device)
        print(f"Epoch {epoch}/{epochs} | Train Loss: {avg_loss:.4f} | Val: {metrics}")

        if metrics["primary"] > best_score:
            best_score = metrics["primary"]
            torch.save(
                {
                    "epoch": epoch,
                    "loss": avg_loss,
                    "val_metrics": metrics,
                    "model_state_dict": model.state_dict(),
                },
                checkpoint_out,
            )
            print(f"  -> Saved best checkpoint to {checkpoint_out}")


def main():
    parser = argparse.ArgumentParser(description="Train accurate GlowScan demographic models.")
    parser.add_argument("--task", choices=["gender", "skin_tone", "age"], required=True)
    parser.add_argument("--csv", type=Path, help="Path to metadata CSV.")
    parser.add_argument("--male-dir", type=Path, help="Folder of male face photos (for gender task).")
    parser.add_argument("--female-dir", type=Path, help="Folder of female face photos (for gender task).")
    parser.add_argument("--epochs", type=int, default=18)
    parser.add_argument("--batch-size", type=int, default=16)
    args = parser.parse_args()

    default_csvs = {
        "gender": MODEL_ROOT / "datasets/metadata/utkface_metadata.csv",
        "skin_tone": MODEL_ROOT / "datasets/metadata/fitzpatrick_metadata.csv",
        "age": MODEL_ROOT / "datasets/metadata/utkface_metadata.csv",
    }
    default_ckpts = {
        "gender": MODEL_ROOT / "checkpoints/gender/gender_model.pth",
        "skin_tone": MODEL_ROOT / "checkpoints/skintone/skintone_model.pth",
        "age": MODEL_ROOT / "checkpoints/age/age_model.pth",
    }

    csv_path = args.csv
    if args.task == "gender" and args.male_dir and args.female_dir:
        csv_path = MODEL_ROOT / "datasets/metadata/custom_gender_metadata.csv"
        count = build_gender_csv_from_folders(args.male_dir, args.female_dir, csv_path)
        print(f"Built custom gender dataset with {count} photos at {csv_path}")

    csv_path = csv_path or default_csvs[args.task]
    if not csv_path.exists():
        raise FileNotFoundError(
            f"Metadata CSV not found: {csv_path}. Supply --csv or place dataset images and generate metadata first."
        )

    train_task(
        task=args.task,
        csv_path=csv_path,
        checkpoint_out=default_ckpts[args.task],
        epochs=args.epochs,
        batch_size=args.batch_size,
    )


if __name__ == "__main__":
    main()

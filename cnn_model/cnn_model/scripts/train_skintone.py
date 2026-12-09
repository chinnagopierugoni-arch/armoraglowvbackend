import sys
from pathlib import Path

sys.path.append(str(Path(__file__).resolve().parents[1]))

from scripts.train_accurate_models import MODEL_ROOT, train_task


def main():
    train_task(
        task="skin_tone",
        csv_path=MODEL_ROOT / "datasets/metadata/fitzpatrick_metadata.csv",
        checkpoint_out=MODEL_ROOT / "checkpoints/skintone/skintone_model.pth",
    )


if __name__ == "__main__":
    main()

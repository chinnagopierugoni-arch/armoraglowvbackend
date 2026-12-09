import sys
from pathlib import Path

sys.path.append(str(Path(__file__).resolve().parents[1]))

from scripts.train_accurate_models import MODEL_ROOT, train_task


def main():
    train_task(
        task="gender",
        csv_path=MODEL_ROOT / "datasets/metadata/utkface_metadata.csv",
        checkpoint_out=MODEL_ROOT / "checkpoints/gender/gender_model.pth",
    )


if __name__ == "__main__":
    main()

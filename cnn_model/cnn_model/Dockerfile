FROM python:3.13-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements-inference.txt ./requirements-inference.txt
RUN python -m pip install --no-cache-dir --disable-pip-version-check \
    --index-url https://pypi.org/simple \
    --extra-index-url https://download.pytorch.org/whl/cpu \
    -r requirements-inference.txt

RUN groupadd --system --gid 10001 inference \
    && useradd --system --uid 10001 --gid 10001 \
        --home-dir /app --no-create-home --shell /usr/sbin/nologin inference

COPY --chown=10001:10001 serve.py ./serve.py
COPY --chown=10001:10001 src/predictors/cnn_predictor.py ./src/predictors/cnn_predictor.py
COPY --chown=10001:10001 src/models/backbone.py ./src/models/backbone.py
COPY --chown=10001:10001 src/models/cnn_model.py ./src/models/cnn_model.py
COPY --chown=10001:10001 src/models/heads.py ./src/models/heads.py
COPY --chown=10001:10001 src/models/model_factory.py ./src/models/model_factory.py
COPY --chown=10001:10001 src/ml/prediction_formatter.py ./src/ml/prediction_formatter.py
COPY --chown=10001:10001 checkpoints/acne/acne_model.pth ./checkpoints/acne/acne_model.pth
COPY --chown=10001:10001 checkpoints/age/age_model.pth ./checkpoints/age/age_model.pth
COPY --chown=10001:10001 checkpoints/face_quality/face_quality_model.pth ./checkpoints/face_quality/face_quality_model.pth
COPY --chown=10001:10001 checkpoints/facial_attributes/facial_attributes_model.pth ./checkpoints/facial_attributes/facial_attributes_model.pth
COPY --chown=10001:10001 checkpoints/gender/gender_model.pth ./checkpoints/gender/gender_model.pth
COPY --chown=10001:10001 checkpoints/portrait/portrait_model.pth ./checkpoints/portrait/portrait_model.pth
COPY --chown=10001:10001 checkpoints/skintone/skintone_model.pth ./checkpoints/skintone/skintone_model.pth

USER 10001:10001

EXPOSE 8080

CMD ["python", "serve.py"]

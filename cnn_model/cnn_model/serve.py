import hmac
import io
import json
import logging
import os
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import Image

MODEL_ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(MODEL_ROOT))

from src.data.portrait_preprocess import NoFaceDetectedError, detect_face_in_image
from src.predictors.cnn_predictor import CNNPredictor
from src.ml.prediction_formatter import format_predictions

MAX_IMAGE_BYTES = 4 * 1024 * 1024
MAX_IMAGE_PIXELS = 16_777_216
REQUEST_READ_TIMEOUT = 5.0
SHUTDOWN_GRACE_SECONDS = 8.0
IMAGE_CONTENT_TYPES = {
    "application/octet-stream": None,
    "image/jpeg": "JPEG",
    "image/png": "PNG",
    "image/webp": "WEBP",
}
AUTH_TOKEN = os.environ.get("CNN_INFERENCE_TOKEN", "").strip()
LOGGER = logging.getLogger("aromaglow.cnn")

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


class InferenceServer(ThreadingHTTPServer):
    timeout = 0.2

    def __init__(self, address, handler):
        super().__init__(address, handler)
        self.draining = False
        self.inference_slot = threading.BoundedSemaphore(1)
        self.active = threading.Condition()
        self.active_requests = 0

    def process_request(self, request, address):
        if self.draining:
            self.shutdown_request(request)
            return
        with self.active:
            self.active_requests += 1
        try:
            super().process_request(request, address)
        except BaseException:
            self.request_finished()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.request_finished()

    def request_finished(self):
        with self.active:
            self.active_requests -= 1
            self.active.notify_all()

    def drain(self):
        self.draining = True
        self.server_close()
        with self.active:
            return self.active.wait_for(
                lambda: self.active_requests == 0, timeout=SHUTDOWN_GRACE_SECONDS
            )


class InferenceHandler(BaseHTTPRequestHandler):
    predictor = None

    def setup(self):
        self.request.settimeout(REQUEST_READ_TIMEOUT)
        super().setup()

    def log_error(self, _format, *_args):
        return

    def log_message(self, _format, *_args):
        return

    def authorized(self):
        if not AUTH_TOKEN:
            return True
        provided = self.headers.get("Authorization", "")
        return hmac.compare_digest(provided.encode("utf-8"), f"Bearer {AUTH_TOKEN}".encode("utf-8"))

    def send_json(self, status, payload):
        body = json.dumps(payload, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path not in ("/health", "/ready"):
            self.send_json(404, {"error": "Not found."})
            return
        if not self.authorized():
            self.send_json(401, {"error": "Not authorized."})
            return

        ready = self.predictor is not None and not self.server.draining
        self.send_json(200 if ready else 503, {"ready": ready})

    def do_POST(self):
        if self.path not in ("/predict", "/detect-face"):
            self.send_json(404, {"error": "Not found."})
            return
        if not self.authorized():
            self.send_json(401, {"error": "Not authorized."})
            return
        if self.path == "/predict" and (self.predictor is None or self.server.draining):
            self.send_json(503, {"error": "The inference model is not ready."})
            return

        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get_all("Transfer-Encoding") or len(lengths) != 1:
            self.send_json(400, {"error": "Invalid image request."})
            return
        raw_length = lengths[0].strip()
        if not raw_length.isascii() or not raw_length.isdecimal():
            self.send_json(400, {"error": "Invalid image request."})
            return
        significant_length = raw_length.lstrip("0")
        if len(significant_length) > len(str(MAX_IMAGE_BYTES)):
            self.send_json(413, {"error": "Image size is outside the allowed limit."})
            return
        length = int(significant_length or "0")
        if length <= 0:
            self.send_json(400, {"error": "Invalid image request."})
            return
        if length > MAX_IMAGE_BYTES:
            self.send_json(413, {"error": "Image size is outside the allowed limit."})
            return

        content_type = self.headers.get_content_type()
        if len(self.headers.get_all("Content-Type", [])) != 1 or content_type not in IMAGE_CONTENT_TYPES:
            self.send_json(415, {"error": "Unsupported image content type."})
            return

        if not self.server.inference_slot.acquire(blocking=False):
            self.send_json(503, {"error": "The inference service is busy. Try again shortly."})
            return
        try:
            self.predict(length, IMAGE_CONTENT_TYPES[content_type], face_only=(self.path == "/detect-face"))
        finally:
            self.server.inference_slot.release()

    def predict(self, length, expected_format, *, face_only=False):
        image_bytes = bytearray()
        deadline = time.monotonic() + REQUEST_READ_TIMEOUT
        try:
            while len(image_bytes) < length:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                self.connection.settimeout(remaining)
                chunk = self.rfile.read1(min(length - len(image_bytes), 65536))
                if not chunk:
                    self.send_json(400, {"error": "Incomplete image request."})
                    return
                image_bytes.extend(chunk)
        except TimeoutError:
            self.connection.settimeout(REQUEST_READ_TIMEOUT)
            self.send_json(408, {"error": "Image request timed out."})
            return
        finally:
            self.connection.settimeout(REQUEST_READ_TIMEOUT)

        try:
            started_at = time.perf_counter()
            with Image.open(io.BytesIO(image_bytes)) as image:
                if expected_format is not None and image.format != expected_format:
                    self.send_json(415, {"error": "Image bytes do not match the declared content type."})
                    return
                if image.width > 4096 or image.height > 4096:
                    self.send_json(400, {"error": "Image dimensions are too large."})
                    return
                image.load()
                rgb = image.convert("RGB")
                if face_only:
                    use_predictor_detector = getattr(self.predictor, "_enforces_face_gate", False) is True
                    face_check = (
                        self.predictor.detect_face(rgb)
                        if use_predictor_detector
                        else detect_face_in_image(rgb)
                    )
                    detected = bool(face_check.get("faceDetected", face_check.get("face_detected", False)))
                    message = face_check.get("message") or face_check.get("reason") or "Face check complete."
                    if not detected:
                        self.send_json(422, {"error": message, "faceDetected": False})
                        return
                    self.send_json(200, {"faceDetected": True, "message": message})
                    return

                if getattr(self.predictor, "_enforces_face_gate", False) is True:
                    self.predictor.verify_face(rgb)
                predictions = self.predictor.predict_image(rgb)
            formatted = format_predictions(predictions)
            elapsed = time.perf_counter() - started_at
            LOGGER.info("CNN prediction completed in %.3f seconds", elapsed)
        except NoFaceDetectedError as error:
            LOGGER.warning("CNN face verification rejected image without a face")
            self.send_json(422, {"error": str(error), "faceDetected": False})
            return
        except Exception as error:
            LOGGER.error("CNN inference failed (%s)", type(error).__name__)
            self.send_json(422, {"error": "The image could not be analyzed by the configured model."})
            return

        self.send_json(200, {"predictions": formatted})


def _configured_port():
    raw_port = os.environ.get("PORT") or os.environ.get("CNN_INFERENCE_PORT", "8080")
    try:
        port = int(raw_port)
    except ValueError as error:
        raise ValueError("PORT must be a valid TCP port.") from error
    if not 1 <= port <= 65535:
        raise ValueError("PORT must be a valid TCP port.")
    return port


def main():
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stdout,
    )
    shutdown_requested = False
    server = None

    def request_shutdown(_signum, _frame):
        nonlocal shutdown_requested
        shutdown_requested = True
        if server is not None:
            server.draining = True

    def register_server(value):
        nonlocal server
        server = value
        server.draining = shutdown_requested

    previous_handler = signal.signal(signal.SIGTERM, request_shutdown)
    try:
        return start_and_serve(lambda: shutdown_requested, register_server)
    finally:
        signal.signal(signal.SIGTERM, previous_handler)
        InferenceHandler.predictor = None


def start_and_serve(shutdown_requested, register_server):
    InferenceHandler.predictor = None
    loading_started = time.perf_counter()
    try:
        if not AUTH_TOKEN and (os.environ.get("K_SERVICE") or os.environ.get("NODE_ENV") == "production"):
            raise ValueError("Inference authentication is required in production.")
        port = _configured_port()
        predictor = CNNPredictor()
        if len(predictor.models) != 7:
            raise RuntimeError("The inference service requires all seven CNN models.")
    except Exception as error:
        LOGGER.exception("CNN model initialization failed (%s)", type(error).__name__)
        return 1

    if shutdown_requested():
        return 0
    InferenceHandler.predictor = predictor
    LOGGER.info(
        "All seven CNN models loaded in %.3f seconds; inference service is ready",
        time.perf_counter() - loading_started,
    )

    try:
        server = InferenceServer(("0.0.0.0", port), InferenceHandler)
        register_server(server)
    except Exception as error:
        LOGGER.exception("CNN inference service could not start (%s)", type(error).__name__)
        return 1

    LOGGER.info("CNN inference HTTP server listening on port %d", port)
    try:
        while not shutdown_requested():
            server.handle_request()
    except KeyboardInterrupt:
        pass
    finally:
        LOGGER.info("CNN inference service shutdown requested")
        if server.drain():
            LOGGER.info("CNN inference requests drained")
        else:
            LOGGER.warning("CNN inference shutdown grace period expired")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

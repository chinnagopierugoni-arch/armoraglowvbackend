import http.client
import io
import json
import os
import signal
import socket
import subprocess
import sys
import time
import threading
import unittest
from unittest import mock

from PIL import Image

import serve


class StubPredictor:
    def __init__(self, error=None):
        self.error = error

    def predict_image(self, image):
        if self.error:
            raise self.error
        if image.mode != "RGB":
            raise AssertionError("The handler must pass an RGB image to the predictor.")
        return {
            "acne": 1,
            "skin_tone": 2,
            "gender": 0,
            "age": 28.5,
            "portrait_score": 4.2,
            "face_quality": 3.8,
            "facial_attributes": [1, 0, 0, 0, 1, 0, 0, 0],
        }


def png_bytes(width=32, height=32):
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), (80, 120, 160)).save(buffer, format="PNG")
    return buffer.getvalue()


class InferenceHandlerTests(unittest.TestCase):
    def setUp(self):
        self.original_predictor = serve.InferenceHandler.predictor
        self.original_token = serve.AUTH_TOKEN
        serve.InferenceHandler.predictor = StubPredictor()
        serve.AUTH_TOKEN = ""
        self.server = serve.InferenceServer(("127.0.0.1", 0), serve.InferenceHandler)
        self.server.daemon_threads = True
        self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.server_thread.start()
        self.port = self.server.server_address[1]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.server_thread.join()
        serve.InferenceHandler.predictor = self.original_predictor
        serve.AUTH_TOKEN = self.original_token

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def test_readiness_is_false_until_a_predictor_is_loaded(self):
        serve.InferenceHandler.predictor = None
        status, payload = self.request("GET", "/ready")
        self.assertEqual(status, 503)
        self.assertEqual(payload, {"ready": False})

        serve.InferenceHandler.predictor = StubPredictor()
        status, payload = self.request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"ready": True})

    def test_valid_synthetic_image_preserves_prediction_contract(self):
        status, payload = self.request(
            "POST",
            "/predict",
            png_bytes(),
            {"Content-Type": "application/octet-stream"},
        )

        self.assertEqual(status, 200)
        self.assertEqual(set(payload["predictions"]), {
            "acne", "skinTone", "genderEstimate", "ageEstimateYears",
            "portraitScore", "faceQualityScore", "facialAttributes",
        })
        self.assertEqual(payload["predictions"]["acne"]["label"], "Mild acne estimate")
        self.assertEqual(payload["predictions"]["skinTone"]["label"], "Medium")
        self.assertEqual(payload["predictions"]["genderEstimate"]["label"], "Male")
        self.assertEqual(payload["predictions"]["ageEstimateYears"], 28.5)

    def test_detect_face_and_face_gate_reject_non_face_with_422(self):
        status, payload = self.request(
            "POST",
            "/detect-face",
            png_bytes(64, 64),
            {"Content-Type": "application/octet-stream"},
        )
        self.assertEqual(status, 422)
        self.assertEqual(payload["faceDetected"], False)
        self.assertIn("not a face", payload["error"].lower())

        class FaceGatedPredictor(StubPredictor):
            _enforces_face_gate = True

            def verify_face(self, image):
                raise serve.NoFaceDetectedError("It is not a face. No human face detected.")

        serve.InferenceHandler.predictor = FaceGatedPredictor()
        with self.assertLogs(serve.LOGGER, level="WARNING"):
            pred_status, pred_payload = self.request(
                "POST",
                "/predict",
                png_bytes(64, 64),
                {"Content-Type": "application/octet-stream"},
            )
        self.assertEqual(pred_status, 422)
        self.assertEqual(pred_payload["faceDetected"], False)
        self.assertIn("not a face", pred_payload["error"].lower())

    def test_invalid_image_is_rejected_without_echoing_input(self):
        marker = b"synthetic-invalid-image"
        with self.assertLogs(serve.LOGGER, level="ERROR") as captured:
            status, payload = self.request(
                "POST",
                "/predict",
                marker,
                {"Content-Type": "application/octet-stream"},
            )

        self.assertEqual(status, 422)
        self.assertEqual(payload, {"error": "The image could not be analyzed by the configured model."})
        self.assertNotIn(marker.decode(), json.dumps(payload))
        self.assertNotIn(marker.decode(), "\n".join(captured.output))

    def test_oversized_image_is_rejected_before_body_read(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.putrequest("POST", "/predict")
            connection.putheader("Content-Type", "application/octet-stream")
            connection.putheader("Content-Length", str(serve.MAX_IMAGE_BYTES + 1))
            connection.endheaders()
            response = connection.getresponse()
            payload = json.loads(response.read())
        finally:
            connection.close()

        self.assertEqual(response.status, 413)
        self.assertEqual(payload["error"], "Image size is outside the allowed limit.")

    def test_unsupported_and_mismatched_content_types(self):
        for content_type in ("text/plain", "image/jpeg"):
            status, _ = self.request("POST", "/predict", png_bytes(), {"Content-Type": content_type})
            self.assertEqual(status, 415)
        status, _ = self.request("POST", "/predict", png_bytes(), {"Content-Type": "image/png"})
        self.assertEqual(status, 200)

    def raw_request(self, headers, body=b"", finish_writing=False):
        with socket.create_connection(("127.0.0.1", self.port), timeout=3) as connection:
            connection.sendall(b"POST /predict HTTP/1.1\r\nHost: localhost\r\n"
                               b"Content-Type: application/octet-stream\r\n" + headers + b"\r\n" + body)
            if finish_writing:
                connection.shutdown(socket.SHUT_WR)
            with http.client.HTTPResponse(connection) as response:
                response.begin()
                return response.status, json.loads(response.read())

    def test_incomplete_body_returns_400(self):
        status, payload = self.raw_request(b"Content-Length: 20\r\n", b"short", finish_writing=True)
        self.assertEqual(status, 400)
        self.assertEqual(payload, {"error": "Incomplete image request."})

    def test_malformed_body_framing_returns_400(self):
        for headers in (b"", b"Content-Length: +5\r\n",
                        b"Content-Length: 5\r\nContent-Length: 5\r\n",
                        b"Transfer-Encoding: chunked\r\nContent-Length: 5\r\n"):
            with self.subTest(headers=headers):
                self.assertEqual(self.raw_request(headers)[0], 400)

    def test_request_body_timeout_releases_capacity(self):
        with mock.patch.object(serve, "REQUEST_READ_TIMEOUT", 0.2):
            self.assertEqual(self.raw_request(b"Content-Length: 20\r\n", b"short")[0], 408)
        self.assertEqual(self.request("POST", "/predict", png_bytes(), {
            "Content-Type": "application/octet-stream",
        })[0], 200)

    def test_inference_limit_keeps_readiness_responsive(self):
        started = threading.Event()
        release = threading.Event()
        predictor = StubPredictor()

        def blocked_prediction(image):
            started.set()
            if not release.wait(3):
                raise RuntimeError("test prediction timed out")
            return predictor.predict_image(image)

        serve.InferenceHandler.predictor = mock.Mock(predict_image=blocked_prediction)
        results = []
        def predict():
            results.append(self.request("POST", "/predict", png_bytes(), {
                "Content-Type": "application/octet-stream",
            })[0])

        request = threading.Thread(target=predict)
        request.start()
        try:
            self.assertTrue(started.wait(3))
            self.assertEqual(self.request("GET", "/ready")[0], 200)
            self.assertEqual(self.request("POST", "/predict", png_bytes(), {
                "Content-Type": "application/octet-stream",
            })[0], 503)
        finally:
            release.set()
            request.join(5)
        self.assertEqual(results, [200])

    def test_inference_errors_return_generic_response(self):
        serve.InferenceHandler.predictor = StubPredictor(RuntimeError("private diagnostic detail"))
        with self.assertLogs(serve.LOGGER, level="ERROR"):
            status, payload = self.request(
                "POST",
                "/predict",
                png_bytes(),
                {"Content-Type": "application/octet-stream"},
            )

        self.assertEqual(status, 422)
        self.assertNotIn("private diagnostic detail", json.dumps(payload))

    def test_prediction_rejects_missing_or_invalid_token(self):
        serve.AUTH_TOKEN = "test-only-token"
        for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": "Bearer naïve"}):
            with self.subTest(headers=headers):
                status, _ = self.request("POST", "/predict", b"invalid image", headers)
                self.assertEqual(status, 401)

    def test_prediction_accepts_valid_token(self):
        serve.AUTH_TOKEN = "test-only-token"
        status, payload = self.request("POST", "/predict", png_bytes(), {
            "Authorization": "Bearer test-only-token",
            "Content-Type": "application/octet-stream",
        })
        self.assertEqual(status, 200)
        self.assertEqual(payload["predictions"]["ageEstimateYears"], 28.5)

    def test_optional_local_worker_token_is_still_supported(self):
        serve.AUTH_TOKEN = "test-only-token"
        status, _ = self.request("GET", "/ready")
        self.assertEqual(status, 401)

        status, payload = self.request(
            "GET",
            "/ready",
            headers={"Authorization": "Bearer test-only-token"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"ready": True})


@unittest.skipUnless(os.name == "posix", "requires POSIX SIGTERM")
class ShutdownTests(unittest.TestCase):
    def test_sigterm_drains_inflight_request_and_closes_listener(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        code = """
import time
import serve
from test_serve import StubPredictor
class Predictor(StubPredictor):
    models = range(7)
    def predict_image(self, image):
        print("prediction-started", flush=True)
        time.sleep(0.75)
        return super().predict_image(image)
serve.CNNPredictor = Predictor
raise SystemExit(serve.main())
"""
        env = dict(os.environ, PORT=str(port), CNN_INFERENCE_TOKEN="", NODE_ENV="test",
                   K_SERVICE="", PYTHONPATH=os.pathsep.join(sys.path))
        with subprocess.Popen([sys.executable, "-c", code], env=env, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True) as child:
            try:
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                            break
                    except OSError:
                        time.sleep(0.05)
                else:
                    self.fail("server never became ready")
                with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
                    image = png_bytes()
                    conn.sendall(f"POST /predict HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: {len(image)}\r\n\r\n".encode() + image)
                    for line in child.stdout:
                        if line.strip() == "prediction-started":
                            break
                    else:
                        self.fail("prediction never started")
                    child.send_signal(signal.SIGTERM)
                    with http.client.HTTPResponse(conn) as response:
                        response.begin()
                        self.assertEqual(response.status, 200)
                        self.assertEqual(len(json.loads(response.read())["predictions"]), 7)
                self.assertEqual(child.wait(timeout=5), 0)
                self.assertIn("requests drained", child.stdout.read())
                with self.assertRaises(OSError):
                    socket.create_connection(("127.0.0.1", port), timeout=0.2)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()


class StartupFailureTests(unittest.TestCase):
    def run_startup(self, predictor_factory):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        serve.InferenceHandler.predictor = None
        with mock.patch.dict(os.environ, {"PORT": str(port)}):
            with mock.patch.object(serve, "CNNPredictor", side_effect=predictor_factory):
                return serve.main()

    def test_production_requires_token_before_loading_models(self):
        with mock.patch.dict(os.environ, {"NODE_ENV": "production"}):
            with mock.patch.object(serve, "AUTH_TOKEN", ""):
                with mock.patch.object(serve, "CNNPredictor") as predictor:
                    with self.assertLogs(serve.LOGGER, level="ERROR"):
                        self.assertEqual(serve.main(), 1)
                    predictor.assert_not_called()

    def test_model_load_failure_exits_nonzero(self):
        with self.assertLogs(serve.LOGGER, level="ERROR"):
            result = self.run_startup(RuntimeError("checkpoint failure"))
        self.assertEqual(result, 1)

        self.assertIsNone(serve.InferenceHandler.predictor)

    def test_startup_rejects_an_incomplete_model_set(self):
        class IncompletePredictor:
            models = {f"model_{index}": object() for index in range(6)}

        with self.assertLogs(serve.LOGGER, level="ERROR"):
            result = self.run_startup(IncompletePredictor)
        self.assertEqual(result, 1)
        self.assertIsNone(serve.InferenceHandler.predictor)


if __name__ == "__main__":
    unittest.main()

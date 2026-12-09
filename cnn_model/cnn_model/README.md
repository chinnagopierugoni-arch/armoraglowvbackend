# GlowScan inference service

This container packages the existing CNN inference code and its seven required
checkpoints for a separate, IAM-protected Cloud Run service. Express remains the
main AromaGlowV API and continues using its current local inference worker until
remote integration is separately implemented and tested. This service does not
contain Firebase Admin or Cloudinary credentials.

## Run the Python tests

From this directory, run:

```powershell
python -m unittest discover -s tests -v
```

The suite includes HTTP contract and error tests, the existing formatter tests,
and a real CPU smoke test that loads all seven checkpoints and predicts on a
synthetic image.

## Build and run the container locally

Docker must be installed and running. From this directory:

```powershell
docker build --platform linux/amd64 -t aromaglowv-glowscan:local .
docker run --rm -p 127.0.0.1:8080:8080 aromaglowv-glowscan:local
```

In another terminal, wait for the real model-load readiness check:

```powershell
Invoke-RestMethod http://127.0.0.1:8080/ready
```

The container loads all seven models before binding to `0.0.0.0:$PORT` (Cloud
Run injects `PORT`) and retains `CNN_INFERENCE_PORT` as a fallback for the
existing local Express worker. Cloud Run's startup probe retries while model
loading completes. The optional `CNN_INFERENCE_TOKEN` continues to protect
local worker requests. Cloud Run must instead be deployed with IAM
authentication required; do not enable unauthenticated access.

## Staging deployment (future; not run)

Use a separate, billing-enabled staging Google Cloud project, not the Firebase
Spark project. First have an Artifact Registry repository and a Vercel OIDC
Workload Identity Federation trust configured by the project administrator.
Grant only the Vercel runtime service account `roles/run.invoker` on this
service. Do not create or use a permanent service-account key.

After that setup is approved, run from this directory in PowerShell, replacing
the project and repository placeholders with staging values (and changing the
region if required):

```powershell
$project = "YOUR_STAGING_PROJECT_ID"
$region = "asia-south1"
$repository = "YOUR_ARTIFACT_REGISTRY_REPOSITORY"
$image = "${region}-docker.pkg.dev/$project/$repository/glowscan:staging"

gcloud auth configure-docker "${region}-docker.pkg.dev"
docker build --platform linux/amd64 -t $image .
docker push $image

gcloud run deploy aromaglowv-glowscan-staging `
  --project $project `
  --region $region `
  --image $image `
  --platform managed `
  --port 8080 `
  --cpu 2 `
  --memory 4Gi `
  --timeout 300s `
  --concurrency 1 `
  --no-allow-unauthenticated `
  --startup-probe "httpGet.path=/ready,httpGet.port=8080,periodSeconds=5,timeoutSeconds=1,failureThreshold=24"
```

These commands only build and deploy the inference container. They do not
change Firebase, Firestore, the Express API, or production traffic. The remote
Express client remains a separate change: it must exchange Vercel OIDC for a
short-lived Google identity token through Workload Identity Federation and call
the Cloud Run HTTPS endpoint with the existing binary image request and
`{predictions: ...}` response contract. Keep Firebase Admin and Cloudinary
configuration exclusively in Express.

## Measurements and limitations

The local Windows CPU smoke measurement (Python 3.13, PyTorch 2.13.0+cpu)
loaded all seven models in 3.78 seconds after 3.86 seconds of Python and ML
library imports. Python process entry to model readiness was 7.64 seconds; one
synthetic 640x480 image inference took 0.72 seconds; peak process working set
was approximately 1,070.8 MiB. These are local measurements, not Cloud Run
cold-start or Linux memory measurements. The seven explicitly included
checkpoints total 740,349,705 bytes (706.05 MiB); other checkpoint files are
excluded. Docker was unavailable in the development environment, so container
build success, Linux cold-start, and final image size remain unverified.
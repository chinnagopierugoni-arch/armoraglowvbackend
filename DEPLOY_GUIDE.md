# Deploy AromaGlowv Backend for Mobile Data & Any-Wi-Fi OTP

Your phone on mobile data or a different Wi-Fi cannot reach a local PC IP (`10.143.109.160`). Host the `backend/` folder on a public HTTPS service so every user can verify OTPs from anywhere.

## Option A: Deploy to Render (Recommended)
1. Push `backend/` to a GitHub repository (make sure `.env` is **not** committed — it is already in `.gitignore`).
2. In [Render](https://dashboard.render.com/), click **New + -> Web Service** (or **Blueprint** using `render.yaml`), select your repo, and set **Root Directory** to `backend` (or `.` if `backend/` is the repo root).
3. Configure:
   - **Build Command:** `npm ci --omit=dev`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/healthz`
4. Add **Environment Variables** in Render:
   - `NODE_ENV` = `production`
   - `FIREBASE_PROJECT_ID` = `aromaglowv-d2670`
   - `FRONTEND_URL` = `https://aromaglowv.in` (or your web storefront origin)
   - `APITXT_AUTH_KEY` = *(paste your APITxT API key from `backend/.env`)*
   - `APITXT_CHANNEL` = `sms`
   - *(Optional)* `APITXT_APP_ID` = *(if assigned in APITxT OTP Whitelist)*
   - *(Optional)* `FIREBASE_SERVICE_ACCOUNT_JSON_BASE64` = *(base64 Firebase service account JSON for saving OTP profiles to Firestore/Auth)*
5. Deploy and copy your public HTTPS URL (e.g. `https://aromaglowv-backend.onrender.com`).

## Option B: Deploy to Railway / Docker / VPS
- The included `Dockerfile` builds and runs `npm start` on port `5000`.
- Set the same environment variables above and attach a public HTTPS domain.

## Link Server IP in APITxT & Update the APK
1. Open your host's **Outbound / Static IP** list (e.g., Render -> Service -> **Connect -> Outbound IP Addresses**).
2. In `apitxt.com/otp-whitelist`, select the **IP address** tab, submit those server IPv4 addresses, and wait for **Approved**.
3. Test your live server:
   ```bash
   curl -X POST https://YOUR-BACKEND-URL/auth/request-otp \
     -H "Content-Type: application/json" \
     -d '{"phone":"YOUR_10_DIGIT_NUMBER"}'
   ```
4. Build the release app pointing at your live HTTPS backend URL:
   ```bash
   flutter build apk --dart-define=API_BASE_URL=https://YOUR-BACKEND-URL
   ```
   Or set that URL directly in `lib/services/backend_constants.dart` and rebuild (`flutter build apk`). (Developer API settings are no longer exposed inside the customer UI.)

# Security refactor — staged rollout

## Current branch
All work in this stage is isolated on `security-refactor`. The `main` branch is not changed.

## What this stage changes
- Moves Firebase Admin credentials and QR signing to a Vercel Express function.
- Adds server-verified Firebase ID-token authentication and role checks.
- Moves lecture creation, ending, QR refresh, attendance marking, student dashboard summaries, attendance history, device registration/reset and recent-attendance reads to the backend.
- Signs QR payloads with HMAC and verifies the signature, current lecture expiry, active state, semester and duplicate attendance server-side.
- Adds a server-side Google Sheets append route using a service account.
- Removes teacher self-registration from the login UI. Teacher provisioning is administrator-only.
- Reads Firebase web config from Vite environment variables.
- Replaces broad database write grants with deny-by-default rules for lecture and attendance writes.

## Required Vercel environment variables
Set these for Preview and Production as appropriate:
- `FIREBASE_DATABASE_URL`
- `FIREBASE_SERVICE_ACCOUNT_JSON` — full Firebase service-account JSON string
- `QR_TOKEN_SECRET` — random secret of at least 32 characters
- `ADMIN_UIDS` — comma-separated Firebase Auth UIDs of trusted administrators
- `ALLOWED_ORIGINS` — comma-separated exact frontend origins
- `CAMPUS_LATITUDE`, `CAMPUS_LONGITUDE`, `CAMPUS_RADIUS_METERS`
- `GOOGLE_SERVICE_ACCOUNT_JSON` — optional service-account JSON for Sheets; share each target spreadsheet with this service-account email
- All `VITE_FIREBASE_*` variables used by the browser app

Generate a QR secret with `openssl rand -hex 32`. Do not put server credentials in any `VITE_*` variable.

## Admin claim bootstrap
Firebase Realtime Database rules recognize the `admin` custom claim. Use the supplied script with the service-account JSON and comma-separated `ADMIN_UIDS` to grant claims, then sign out and back in so Firebase refreshes the ID token. The backend also checks the server-side UID allowlist.

## Important rollout warning
The rules file is intentionally stricter. Before publishing it to the live Firebase project, verify the current admin UIDs and test all app flows against a staging Firebase project. Teacher reports, admin dashboards and teacher settings retain direct Firebase access under role-restricted rules. Validate these screens in staging before production rollout. Do not blindly publish rules to production.

## Known limitations in this stage
- Browser geolocation is still client-provided and can be spoofed on compromised devices. Server-side distance validation is a useful check, not cryptographic proof of physical presence.
- Device fingerprinting is not a strong identity factor.
- Teacher provisioning API expects the teacher's Firebase Auth account to exist first; an admin then assigns the teacher role and subjects.
- A database transaction prevents duplicate attendance writes at the lecture/student path. A transient failure during the secondary personal-history update can require reconciliation.
- Teacher reports, admin dashboards and teacher settings still use authorized direct Firebase reads/writes; these need further API migration if you want every database operation routed through Express.
- Rate limiting currently uses per-instance memory. For high-volume production use, replace it with a shared store such as Redis/Upstash.

## Verification
Run:
```bash
npm install
npm run build
```
Then test student registration/login, teacher login, lecture create/refresh/end, expired and replayed QR, wrong semester, duplicate attendance, and unauthorized roles in a staging project.

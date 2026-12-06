# Basubasa web (React)

Mobile-first React 19 + Vite + TypeScript client. It talks only to the documented r11 API.

## Run against local staging
1. Start the local API, then leave it running. Inside WSL, run:

   ```
   python3 tools/local-staging/local_staging.py up
   ```

   - **First run:** installs PG18 on a private socket, the r11 chain and the synthetic seed.
   - **API address:** `http://127.0.0.1:3000/api`.
2. Start the frontend from Windows, in the repo root:

   ```
   npm --prefix frontend install
   npm --prefix frontend run dev
   ```

   Then open http://localhost:5173.
3. Log in as a seeded test account. The emails and the shared local-only password are in `tools/local-staging/seed-accounts.json`.

**Other commands:**
- `python3 tools/local-staging/route_sweep.py` re-checks every frontend-relevant route.
- `local_staging.py down` stops PostgreSQL.
- `local_staging.py reset` deletes the synthetic cluster.

## Build
`npm --prefix frontend run build` writes `frontend/dist/`. In production, nginx serves it and proxies same-origin `/api`. Set `VITE_API_BASE_URL` only when the API lives on another origin.

## Testing the review-only D27–D30 fixes
Inside WSL:

```
python3 tools/local-staging/review_overlay.py build
python3 tools/local-staging/review_overlay.py sql
python3 tools/local-staging/review_overlay.py up
```

- `build` makes a disposable lab copy of `backend/` with the D27, D29 and D30 patches applied. The authoritative source is not changed.
- `sql` applies D28 and the D27 database activation to the local staging database.
- `up` runs the API from the lab copy.

Then run `python tools/local-staging/acceptance.py` (44 checks). See `BASUBASA_INTEGRATION_REPORT_D27_D30.md`.

## Known backend blockers (authoritative source, without the overlay)
These are visible in the UI; see `BASUBASA_LAUNCH_PLAN.md` §2.
- **D27:** posting, likes and new follows fail until the identity flags and chain step 03 are approved together.
- **D28:** registration fails until the `socialapp` grants on `accounts` are approved.
- **D29:** the per-IP rate limit (300 requests per 15 minutes) is shared by users behind one IP.
- **D30:** there is no own-profile field on `/auth/me`. Without the overlay, the Profile tab can't resolve your own username.

Stories and Highlights show a "switched off" state, because their routes are not mounted while the flags are off.

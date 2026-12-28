# Release checklist

## Before tagging

1. Confirm versions match in:
   - `package.json`
   - `apps/api/package.json`
   - `apps/dashboard/package.json`
   - `package-lock.json` (`version` at the root and both workspace package entries)
2. Update `CHANGELOG.md` with the release date and all notable changes.
3. Run from the repository root:

   ```bash
   npm run typecheck
   npm run build
   npm run test:all -w @kyoorouter/api
   ```

4. If Docker and PostgreSQL are available, run the deployment check:

   ```bash
   npm run init:env
   docker compose up --build -d
   curl -fsS http://localhost:3000/healthz
   curl -fsS http://localhost:3000/readyz
   docker compose down
   ```

   Complete first-run setup at `http://localhost:3000` and optionally run
   `scripts/live-smoke.mjs` with a real client key, alias, and provider key.

5. Check `git status` contains no `.env`, SQLite files, logs, or generated
   `dist/` files.
6. Commit the release preparation and create the annotated tag:

   ```bash
   git add package.json package-lock.json apps/api/package.json apps/dashboard/package.json CHANGELOG.md README.md docs/release-checklist.md
   git commit -m "chore(release): v0.1.0"
   git tag -a v0.1.0 -m "KyooRouter v0.1.0"
   git push origin main --follow-tags
   ```

## Verification status for v0.1.0

- Typecheck, build, and the current 13-file / 80-test suite pass on SQLite (the v0.1.0 release run had 11 files / 70 tests before the security audit regression tests were added).
- The same full suite passes with `TEST_DATABASE_URL` pointing at PostgreSQL
  16.16 (integration harnesses use temporary PostgreSQL databases).
- Docker Compose was run with Docker 29.10.2 / Compose v5.8.1: the image built,
  PostgreSQL became healthy, the app started, `/readyz` returned
  `{"status":"ready","db":"postgres"}`, first-run setup and API key creation
  worked, and login still worked after restarting the app container.
- Live provider APIs have not been called because no provider credentials were
  supplied. Use `scripts/live-smoke.mjs` in an environment with real credentials
  to check a specific upstream/model.

To run the PostgreSQL integration suite yourself:

```bash
TEST_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/postgres' \
  npm run test:all -w @kyoorouter/api
```

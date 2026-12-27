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

## Not yet verified in the development environment

The release test run used SQLite. Docker Compose, PostgreSQL runtime, and live
provider credentials were not available, so those checks must be run in an
environment that provides them before announcing the release.

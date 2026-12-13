# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Component versions currently ship together: frontend `1.0.0`, browser extension
`1.0.0` (see `extension/manifest.json`). No tagged GitHub release has been cut yet;
everything below is on the default branch (`browser-intelligent`).

## [Unreleased]

### Added

- Release-readiness (PUB-01…PUB-06): professional repository files —
  `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, this changelog, GitHub issue/PR
  templates, and Dependabot configuration.
- README badges (CI, license), hero screenshot, and a License section.
- `API_DEV_PORT` (host `:8004` → container `:8003`) so the Docker dev API can run
  alongside the native backend on `:8003` without a port clash.
- Bookmark-folder import in the browser extension (U-EXT-05).

### Changed

- Pinned port defaults everywhere: shared Docker Postgres `pgvector/pg17` on
  loopback `:5436` for native dev, Docker dev, and production; native backend
  `:8003` + Vite `:5175`; Docker dev Vite `:5176`; production nginx `:3002`.
- `.env.example` repaired: de-duplicated and upper-cased `ENABLE_RERANKING`,
  `RERANKER_MODEL_PATH=…`, documented `TRANSCRIBE_PROVIDER`/`GROQ_API_KEY`
  correctly (provider `none` by default), removed spaces around `=`, fixed a
  mojibake comment, and pointed `DATABASE_URL` examples at `:5436`.
- `frontend/package.json` now declares `"license": "MIT"`; `npm run preview`
  uses the pinned `:5175` instead of the stale `:5173`.

### Fixed

- `/api/config` masking now also covers `groq_api_key` (it could be reported
  unmasked once speech-to-text was enabled).
- Stale `8001`/`5173`/`5174` references removed from UI hints, scripts, and docs
  (`use-extension.md`, README) so diagnostics point at the real pinned ports.
- Duplicated blockquote in `docs/reference/README.md` removed; README no longer
  claims the extension declares `file://` hosts (it does not).

### Security

- `SECURITY.md` now documents supported versions and private vulnerability
  reporting guidance.

[Unreleased]: https://github.com/sheikhamir1/browser-intelligent/compare/browser-intelligent...HEAD

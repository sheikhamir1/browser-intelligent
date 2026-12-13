# =============================================================================
# One entry point for both run modes. `make` needs no arguments and changes
# nothing; `make help` lists everything.
#
# Windows: make is usually absent - every target below is a single command (or
# two) documented in README.md, so you can skip make entirely.
# =============================================================================

SHELL := /bin/bash
ROOT  := $(shell pwd)
VENV  ?= $(ROOT)/backend/.venv
PY    := $(VENV)/bin/python
PIP   := $(VENV)/bin/pip
API_PORT ?= 8003
WEB_PORT ?= 5175
PROD_PORT ?= 3002

.PHONY: help
help: ## show this list
	@echo "Browser Intelligence RAG - make targets"
	@grep -hE '^[a-zA-Z0-9_.-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'
	@echo ""
	@echo "  local:  make setup -> make db -> make api -> make web   (4 terminals or one each)"
	@echo "  docker: make docker-up   (dev, hot reload)  /  make docker-prod (nginx build)"

# ------------------------------------------------------------------ one-time --

.PHONY: env
env: ## create .env from the template (never overwrites an existing one)
	@test -f .env && echo ".env already exists - left untouched" || (cp .env.example .env && echo "created .env - now put your key in GOOGLE_API_KEY")

.PHONY: setup
setup: env ## venv + backend deps + frontend deps
	python3 -m venv backend/.venv
	$(PIP) install --upgrade pip
	$(PIP) install -r backend/requirements.txt
	cd frontend && npm install

# ------------------------------------------------------------------- database --

.PHONY: db
db: ## postgres + pgvector in a container, in the background (data survives)
	docker run -d --name bi-postgres -p 127.0.0.1:$(or $(POSTGRES_PORT),5436):5432 \
		-e POSTGRES_USER=$${POSTGRES_USER:-postgres} -e POSTGRES_PASSWORD=$${POSTGRES_PASSWORD:-postgres} \
		-e POSTGRES_DB=$${POSTGRES_DB:-browser_intelligence} \
		-v bi-pgdata:/var/lib/postgresql/data \
		--health-cmd "pg_isready -U $${POSTGRES_USER:-postgres}" --health-interval 5s \
		pgvector/pgvector:pg17
	@echo "waiting for pg_isready..."
	@until docker exec bi-postgres pg_isready -U $${POSTGRES_USER:-postgres} >/dev/null 2>&1; do sleep 1; done
	@echo "postgres ready on localhost:5436"

.PHONY: db-stop
db-stop: ## stop/remove the standalone postgres container (volume kept)
	docker rm -f bi-postgres

.PHONY: init-db
init-db: ## create extension + tables + indexes (idempotent)
	cd backend && $(PY) -m app.db.init_db

.PHONY: seed
seed: ## ingest a few real pages so the dashboard is not empty
	bash scripts/seed_samples.sh

# ------------------------------------------------------------------- servers --

.PHONY: api
api: ## uvicorn with reload on port 8003 (override with API_PORT=)
	cd backend && $(PY) -m uvicorn app.main:app --host 0.0.0.0 --port $(API_PORT) --reload --reload-dir app

.PHONY: web
web: ## vite dev server on port 5175 (override with WEB_PORT=; proxies /api)
	cd frontend && npm run dev -- --host 0.0.0.0 --port $(WEB_PORT)

.PHONY: web-build
web-build: ## production bundle into frontend/dist
	cd frontend && npm run build

# ---------------------------------------------------------------------- tests --

.PHONY: test
test: test-backend test-frontend ## everything

.PHONY: test-backend
test-backend: ## pytest (integration/live suites skipped unless a DB/key exists)
	cd backend && $(PY) -m pytest -q

.PHONY: test-live
test-live: ## the real-Gemini tests only (needs GOOGLE_API_KEY in .env)
	cd backend && $(PY) -m pytest -m live -q -s

.PHONY: test-frontend
test-frontend: ## vitest + the two static guards (API paths, extension)
	cd frontend && npm run test
	node scripts/check_extension.mjs

.PHONY: lint
lint: ## ruff + eslint
	cd backend && $(PY) -m ruff check app tests
	cd backend && $(PY) -m ruff format --check app tests
	cd frontend && npm run lint

.PHONY: check
check: ## every static gate that does not need a browser or a database
	cd frontend && npm run lint && npm run check:api
	cd frontend && npx vitest run
	node scripts/check_extension.mjs
	python3 scripts/check_docker.py
	python3 scripts/check_env_template.py
	cd backend && $(PY) -m ruff check app tests
	cd backend && $(PY) -m ruff format --check app tests

# --------------------------------------------------------------------- docker --

.PHONY: docker-up
docker-up: env ## dev stack (postgres + hot-reload api + vite)
	docker compose --profile dev up -d --build postgres api-dev frontend
	@echo "frontend http://localhost:$${FRONTEND_PORT:-5176}"
	@echo "api-dev  http://localhost:$${API_DEV_PORT:-8004}/docs"

.PHONY: docker-logs
docker-logs: ## tail api/frontend/postgres logs
	docker compose logs -f --tail 80

.PHONY: docker-ps
docker-ps: ## status + healthchecks
	docker compose ps

.PHONY: docker-down
docker-down: ## stop; the database volume (and your documents) survive
	docker compose down

.PHONY: docker-reset
docker-reset: ## stop and DELETE all indexed data
	docker compose down -v
	docker volume rm -f browser-intelligence-pgdata || true

# Local models: run Ollama natively on the host and set
# OLLAMA_BASE_URL=http://host.docker.internal:11434 in .env (no compose override).
# A containerized Ollama exists only in the ephemeral test stack (docker-compose.e2e.yml).

.PHONY: docker-seed
docker-seed: ## ingest sample pages into the running stack
	BASE=http://localhost:$${API_DEV_PORT:-8004} bash scripts/seed_samples.sh

.PHONY: docker-prod
docker-prod: env ## built SPA behind nginx on port 3002 (override with PROD_PORT=)
	docker compose up -d --build
	@echo "one origin now: http://localhost:$${PROD_PORT:-3002} (app, /api, /docs)"

.PHONY: docker-prod-down
docker-prod-down:
	docker compose down

.PHONY: docker-test
docker-test: ## run the backend test suite inside the api container
	docker compose exec api python -m pytest -q

# syntax=docker/dockerfile:1
# =============================================================================
# Backend image: FastAPI + LangChain + pgvector-aware SQLAlchemy.
#
# Built from the REPO ROOT as the context (docker-compose passes `context: .`)
# so that both `backend/` and the shared `scripts/` directory are available.
# Never COPY `.env`: secrets belong in `env_file:`/`environment:` at run time.
#
#   docker build -f backend/Dockerfile -t bi-api .
# =============================================================================

# `slim` + explicit python 3.12: the app targets >=3.11, and slim keeps the image
# small while still having a libc (alpine + psycopg binary wheels can surprise
# you with musl issues; -m uselinux would too).
FROM python:3.12-slim AS base

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# libpq is needed by psycopg3's binary wheel only in source builds, but curl is
# used by the healthcheck below, so both are installed (and `--no-install-recommends`
# keeps it lean).
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl libpq5 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first: this layer is cached until requirements.txt changes, so
# editing code does not re-run pip on every rebuild.
#
# torch is installed FIRST and explicitly from the PyTorch CPU index: the default
# PyPI wheel bundles several GB of CUDA libraries (libtorch_cuda.so) that this app
# never uses - the reranker runs on CPU - and that do not fit on a CI runner's
# disk (the image was 6.42GB, mostly CUDA). Keep this pin in step with
# requirements.txt; pip then leaves the CPU build alone when it installs the rest.
COPY backend/requirements.txt /app/requirements.txt
RUN pip install --upgrade pip \
    && pip install --no-cache-dir torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu \
    && pip install --no-cache-dir -r /app/requirements.txt

COPY backend/app /app/app

# Non-root. The bind mount in the dev compose file is owned by the host user, so
# the uid is deliberately overridable (`--user`), and nothing here writes to disk.
RUN useradd --create-home --shell /usr/sbin/nologin --uid 10001 bi && chown -R bi:bi /app
USER bi

EXPOSE 8001
ENV BACKEND_HOST=0.0.0.0 \
    BACKEND_PORT=8001 \
    ENVIRONMENT=production \
    AUTO_INIT_SCHEMA=true \
    LOG_JSON=true

# `HEALTHCHECK CMD curl -f http://127.0.0.1:8001/api/health/ready` is a container-level
# gate, but compose also defines its own (with a start period) so that schema init
# has time to finish; keeping only compose's avoids two different notions of ready.
CMD ["sh", "-c", "exec uvicorn app.main:app --host \"$BACKEND_HOST\" --port \"$BACKEND_PORT\" --proxy-headers --forwarded-allow-ips '*'"]

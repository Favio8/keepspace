# Multi-stage Dockerfile for KeepSpace Worker + Desktop Web Console
ARG NODE_IMAGE=node:22-slim
ARG PYTHON_IMAGE=python:3.12-slim
FROM ${NODE_IMAGE} AS viewer-builder
WORKDIR /build/packages/viewer
COPY packages/viewer/package*.json ./
RUN npm ci
COPY packages/viewer/*.html packages/viewer/tsconfig*.json packages/viewer/vite*.ts ./
COPY packages/viewer/src/ ./src/
COPY packages/viewer/public/ ./public/
COPY samples/demo_scene/ /build/samples/demo_scene/
RUN npm run build

FROM ${PYTHON_IMAGE} AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=4 -o Acquire::https::Timeout=120 update --error-on=any \
    && apt-get -o Acquire::Retries=4 -o Acquire::https::Timeout=180 install -y --no-install-recommends ffmpeg curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /repo/apps/worker
COPY apps/worker/requirements.txt ./
RUN pip install --timeout 180 --no-cache-dir -r requirements.txt

COPY apps/worker/app/ ./app/
COPY apps/worker/run.py ./
COPY --from=viewer-builder /build/samples/demo_scene /repo/samples/demo_scene
COPY --from=viewer-builder /build/packages/viewer/dist /repo/packages/viewer/dist

ENV HOST=0.0.0.0 \
    PORT=8787 \
    VAULT_DIR=/repo/vault \
    DATA_DIR=/repo/data \
    SAMPLES_DIR=/repo/samples \
    VIEWER_DIST_DIR=/repo/packages/viewer/dist \
    RECONSTRUCTION_ENGINE=mock

RUN useradd --create-home --uid 10001 keepspace \
    && install -d -o keepspace -g keepspace /repo/vault /repo/data
USER keepspace
EXPOSE 8787

VOLUME ["/repo/vault", "/repo/data"]

CMD ["python", "run.py"]

FROM node:22-bookworm-slim

# Tools the agent commonly needs when building small tools / analysing files
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates python3 python3-pip python3-venv ripgrep procps curl \
    && rm -rf /var/lib/apt/lists/*

# Pinned to the version verified against the exam gateway (Responses API)
ARG CODEX_VERSION=0.175.0
RUN npm install -g @openai/codex@${CODEX_VERSION} && npm cache clean --force

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY public ./public
COPY agent ./agent
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && chmod +x /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /data && chown -R node:node /data /app

# Run as non-root; the agent only gets write access to /data (sessions + Codex state)
USER node
ENV DATA_DIR=/data \
    CODEX_HOME=/data/codex-home \
    PORT=8080
EXPOSE 8080
VOLUME ["/data"]
ENTRYPOINT ["docker-entrypoint.sh"]

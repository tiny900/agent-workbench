#!/bin/sh
# Generate the Codex config from env at container start. The API key itself is
# never written to disk: Codex reads it from $MODEL_API_KEY via env_key.
set -e
: "${MODEL_API_BASE_URL:?MODEL_API_BASE_URL is required}"
: "${MODEL_API_KEY:?MODEL_API_KEY is required}"
mkdir -p "$CODEX_HOME"
cat > "$CODEX_HOME/config.toml" <<TOML
model = "${MODEL_NAME:-linext-5.3-luna}"
model_provider = "exam"
# The gateway only accepts client-executed function/custom tools, so turn off
# server-side/hosted tools that Codex would otherwise advertise.
web_search = "disabled"

[model_providers.exam]
name = "exam"
base_url = "${MODEL_API_BASE_URL}"
env_key = "MODEL_API_KEY"
wire_api = "responses"
request_max_retries = 3
stream_max_retries = 3

[agents]
enabled = false

[features]
goals = false
image_generation = false
TOML
cp /app/agent/AGENTS.md "$CODEX_HOME/AGENTS.md"
exec node /app/server/index.js

#!/usr/bin/env bash
# #1485：只能在 GitHub 托管的临时 Linux runner 执行。
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]

compose=(docker compose -p ds-1485 -f deploy/docker-compose.opensandbox.yml)
evidence=upgrade-evidence
mkdir -p "$evidence"
cleanup() {
  docker logs deepsonar-opensandbox > "$evidence/server.log" 2>&1 || true
  docker ps -a --format '{{.Names}} {{.Status}}' > "$evidence/containers.txt"
  docker ps -aq --filter 'name=^sandbox-' | xargs -r docker rm -f
  "${compose[@]}" down -v
  if [[ -n ${trial_volume:-} ]]; then docker volume rm "$trial_volume"; fi
}
trap cleanup EXIT
script=packages/runtime-sandbox/src/opensandbox-version.ts
mapfile -t refs < <(grep -oE 'docker.io/opensandbox/(server|execd|egress)@sha256:[a-f0-9]{64}' "$script")
[[ ${#refs[@]} == 3 ]]
export OPENSANDBOX_SERVER_IMAGE=${refs[0]}
OPENSANDBOX_TRIAL_GUEST=$(node -e '
  const { images } = require("./deploy/runtime-image-registry.json");
  process.stdout.write(images.find(x => x.image_key === "deepsonar-base").versions[0].image_ref);
')
export OPENSANDBOX_TRIAL_GUEST
[[ $OPENSANDBOX_TRIAL_GUEST =~ @sha256:[a-f0-9]{64}$ ]]
platform="linux/$OPENSANDBOX_TRIAL_ARCH"
[[ $(docker info --format '{{.Architecture}}') == "$(uname -m)" ]]
for image in "${refs[@]}" "$OPENSANDBOX_TRIAL_GUEST"; do
  printf '%s\n' "$image" | tee -a "$evidence/images.txt"
  docker buildx imagetools inspect --raw "$image" | jq -er \
    --arg arch "$OPENSANDBOX_TRIAL_ARCH" \
    '.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch) | .digest' \
    | tee -a "$evidence/images.txt"
  docker pull --platform "$platform" "$image"
  docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$image" \
    | tee -a "$evidence/images.txt"
done
if [[ $OPENSANDBOX_TRIAL_SDK == 1.3.0 ]]; then
  baseline=$(git show "HEAD:$script" | grep -oE 'docker.io/opensandbox/server@sha256:[a-f0-9]{64}')
  fixture="$PWD/agent-harness/opensandbox/opensandbox-upgrade-sqlite.py"
  docker pull --platform "$platform" "$baseline"
  trial_volume=$(docker volume create)
  run_db_phase() {
    docker run --rm --network=none \
      -v "$trial_volume:/db" -v "$fixture:/sqlite-fixture.py:ro" \
      --entrypoint /app/.venv/bin/python3 "$1" /sqlite-fixture.py "$2"
  }
  {
    run_db_phase "$baseline" seed
    run_db_phase "$OPENSANDBOX_SERVER_IMAGE" upgrade
    run_db_phase "$baseline" readback
  } | tee "$evidence/sqlite.txt"
fi
OPENSANDBOX_TRIAL_BRIDGE=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
export OPENSANDBOX_TRIAL_BRIDGE
OPENSANDBOX_SCHEMA_GATE_REQUIRED=1 pnpm --filter @deepsonar/scheduler exec tsx --test \
  ../../packages/runtime-sandbox/src/opensandbox-config-schema-gate.test.ts \
  | tee "$evidence/schema.txt"
"${compose[@]}" up -d
ready=false
for _ in $(seq 1 30); do
  if curl -fsS -H "OPEN-SANDBOX-API-KEY: $OPEN_SANDBOX_API_KEY" \
    'http://127.0.0.1:18081/v1/sandboxes?page=1&pageSize=1' > /dev/null; then
    ready=true
    break
  fi
  sleep 2
done
[[ $ready == true ]]
pnpm --filter @deepsonar/scheduler exec tsx \
  ../../agent-harness/opensandbox/opensandbox-upgrade.e2e.ts 2>&1 | tee "$evidence/live.txt"

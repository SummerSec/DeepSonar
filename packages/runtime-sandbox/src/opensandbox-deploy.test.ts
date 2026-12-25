import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  OPENSANDBOX_EGRESS_BASE_IMAGE,
  OPENSANDBOX_EGRESS_IMAGE,
  OPENSANDBOX_EXECD_IMAGE,
  OPENSANDBOX_K8S_SERVER_IMAGE,
  OPENSANDBOX_SERVER_IMAGE,
} from "./opensandbox-version.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function parseTomlInt(toml: string, key: string): number | undefined {
  const match = toml.match(new RegExp(`^${key}\\s*=\\s*(-?\\d+)\\s*$`, "m"));
  return match ? Number(match[1]) : undefined;
}

function assertDockerHostPortPool(toml: string, label: string): void {
  const docker = toml.match(/\[docker\]([\s\S]*?)(?=\n\[|$)/);
  assert.ok(docker, `${label}: [docker] section must exist`);
  const min = parseTomlInt(docker[1], "port_range_min");
  const max = parseTomlInt(docker[1], "port_range_max");
  assert.equal(typeof min, "number", `${label}: docker.port_range_min must be set`);
  assert.equal(typeof max, "number", `${label}: docker.port_range_max must be set`);
  assert.ok(min! < max!, `${label}: port_range_min must be less than port_range_max`);
  assert.ok(max! - min! >= 100, `${label}: official schema requires a range of at least 100 ports`);
  assert.notDeepEqual({ min, max }, { min: 40000, max: 60000 }, `${label}: must not regress to the OpenSandbox default 40000-60000 pool`);
  assert.ok(max! <= 49000, `${label}: must stay below Windows ephemeral / Hyper-V excluded ports`);
}

test("OpenSandbox deploy pins official schema and immutable digests", () => {
  const toml = readFileSync(join(root, "deploy/opensandbox/config.toml"), "utf8");
  const compose = readFileSync(join(root, "deploy/docker-compose.opensandbox.yml"), "utf8");
  assert.match(toml, /network_mode = "bridge"/);
  assert.match(toml, /no_new_privileges = true/);
  assert.match(toml, /drop_capabilities = \["ALL"\]/);
  assert.match(toml, /type = "sqlite"/);
  assert.match(toml, /\[ingress\][\s\S]*?mode = "direct"/);
  assert.doesNotMatch(toml, /\[ingress\][\s\S]*?mode = "gateway"/);
  assert.doesNotMatch(toml, /(?:^|\s)latest(?:\s|$)|network_mode = "host"|api_key_env|^\s*driver\s*=/m);
  assert.match(toml, new RegExp(OPENSANDBOX_EXECD_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(toml, new RegExp(OPENSANDBOX_EGRESS_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(compose, new RegExp(OPENSANDBOX_SERVER_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(compose, /OPENSANDBOX_SERVER_API_KEY/);
  assert.match(compose, /127\.0\.0\.1:18081:8080/);
  assert.doesNotMatch(compose, /127\.0\.0\.1:8080:8080/);
  assert.match(compose, /driver: bridge/);
  assert.doesNotMatch(compose, /:latest|network_mode:\s*host/);
});


test("OpenSandbox Docker ingress defaults to direct until server supports docker gateway (#556)", () => {
  const toml = readFileSync(join(root, "deploy/opensandbox/config.toml"), "utf8");
  const ingress = toml.match(/\[ingress\]([\s\S]*?)(?=\n\[|$)/);
  assert.ok(ingress, "missing [ingress]");
  assert.match(ingress[1], /mode = "direct"/);
  assert.doesNotMatch(ingress[1], /mode = "gateway"/);
  assert.match(toml, /#556/);
  assert.match(toml, /#548/);
});

test("OpenSandbox compose mounts /.dockerenv so Podman in-container detection matches Docker", () => {
  const files = [
    "deploy/docker-compose.opensandbox.yml",
    "deploy/docker-compose.opensandbox.prod.yml",
    "deploy/docker-compose.worker.yml",
  ];
  for (const file of files) {
    const compose = readFileSync(join(root, file), "utf8");
    assert.match(compose, /opensandbox\/dockerenv:\/\.dockerenv:ro/, file);
  }
  const marker = readFileSync(join(root, "deploy/opensandbox/dockerenv"), "utf8");
  assert.match(marker, /#422/);
});

test("OpenSandbox Docker host port pool stays below the Windows excluded band", () => {
  assertDockerHostPortPool(readFileSync(join(root, "deploy/opensandbox/config.toml"), "utf8"), "deploy/opensandbox/config.toml");
});

test("OpenSandbox Docker host port pool assertion rejects missing keys and the default 40000-60000 range", () => {
  assert.throws(
    () => assertDockerHostPortPool("[docker]\nnetwork_mode = \"bridge\"\n", "missing-keys"),
    /port_range_min must be set/,
  );
  assert.throws(
    () => assertDockerHostPortPool("[docker]\nport_range_min = 40000\nport_range_max = 60000\n", "default-pool"),
    /must not regress to the OpenSandbox default 40000-60000 pool/,
  );
});


test("deploy.sh bounds compose up and keeps final readiness gate (#726)", () => {
  const deploySh = readFileSync(join(root, "deploy/deploy.sh"), "utf8");
  const bounded = readFileSync(join(root, "deploy/bounded-wait.sh"), "utf8");
  const compat = readFileSync(join(root, "deploy/docker-compose.podman-compat.yml"), "utf8");
  const prod = readFileSync(join(root, "deploy/docker-compose.prod.yml"), "utf8");
  assert.match(deploySh, /bounded-wait\.sh/);
  assert.match(deploySh, /ds_run_bounded/);
  assert.match(deploySh, /ds_wait_entry_ready/);
  assert.match(deploySh, /refusing success via service_started alone/);
  assert.match(bounded, /ds_dump_deploy_diagnostics/);
  assert.match(compat, /condition: service_started/);
  // Default prod path still uses service_healthy; compat is opt-in / Podman auto.
  assert.match(prod, /condition: service_healthy/);
  assert.match(prod, /silo-init: silo not ready after 120s/);
});

test("managed OpenSandbox resource preflight shares the server Engine and remains mandatory under Podman compatibility", () => {
  const readRepo = (file: string) => readFileSync(join(root, file), "utf8");
  for (const file of ["deploy/docker-compose.opensandbox.yml", "deploy/docker-compose.opensandbox.prod.yml", "deploy/docker-compose.worker.yml"]) {
    const yaml = readRepo(file);
    const init = yaml.slice(yaml.indexOf("  opensandbox-resource-preflight:"), yaml.indexOf("\n  opensandbox:"));
    const server = yaml.slice(yaml.indexOf("\n  opensandbox:"));
    assert.equal(init.match(/image: ([^\n]+)/)?.[1], server.match(/image: ([^\n]+)/)?.[1]);
    assert.match(init, /network_mode: none/);
    assert.match(init, /read_only: true/);
    assert.match(init, /cap_drop: \[ALL\]/);
    assert.match(init, /no-new-privileges:true/);
    assert.match(init, /entrypoint:.*\/app\/\.venv\/bin\/python3.*resource-preflight\.py/);
    assert.match(init, /resource-preflight\.py:.*:ro/);
    const socketSource = file.endsWith("opensandbox.yml") ? "/var/run/docker.sock" : "${DEEPSONAR_DOCKER_SOCK:-/var/run/docker.sock}";
    assert.ok(init.includes(socketSource + ":/var/run/docker.sock:ro"));
    assert.ok(server.includes(socketSource + ":/var/run/docker.sock"));
    assert.match(yaml, /\n  opensandbox:\s+depends_on:\s+opensandbox-resource-preflight:\s+condition: service_completed_successfully/);
  }
  assert.doesNotMatch(readRepo("deploy/docker-compose.podman-compat.opensandbox.yml"), /opensandbox-resource-preflight|service_completed_successfully/);
  assert.doesNotMatch(readRepo("deploy/docker-compose.opensandbox.k8s.yml"), /opensandbox-resource-preflight/);
  const script = readRepo("deploy/opensandbox/resource-preflight.py");
  assert.match(script, /connection\.request\("GET", "\/info"\)/);
  assert.doesNotMatch(script, /connection\.request\("(?:POST|PUT|DELETE)"/);
});

test("production, worker and external Kubernetes share authenticated List readiness", () => {
  for (const file of ["deploy/docker-compose.opensandbox.prod.yml", "deploy/docker-compose.worker.yml",
    "deploy/docker-compose.opensandbox.k8s.yml"]) {
    const compose = readFileSync(join(root, file), "utf8");
    assert.match(compose, /management-health\.py:\/etc\/opensandbox\/management-health\.py:ro/);
    assert.match(compose, /test: \["CMD", "\/app\/\.venv\/bin\/python3", "\/etc\/opensandbox\/management-health\.py"\]/);
    assert.doesNotMatch(compose, /(?:8080|18084)\/health|readiness-probe\.py/);
    assert.match(compose, /OPENSANDBOX_SERVER_API_KEY/);
    assert.match(compose, /OPENSANDBOX_PROBE_PORT: "(?:8080|18084)"/);
  }
  const external = readFileSync(join(root, "deploy/opensandbox/config.k8s.external.toml"), "utf8");
  const k8sCompose = readFileSync(join(root, "deploy/docker-compose.opensandbox.k8s.yml"), "utf8");
  const port = external.match(/^port = (\d+)$/m)?.[1];
  assert.ok(port, "external server configuration declares its management port");
  assert.ok(k8sCompose.includes(`OPENSANDBOX_PROBE_PORT: "${port}"`));
  const productionCompose = readFileSync(join(root, "deploy/docker-compose.opensandbox.prod.yml"), "utf8");
  const mountedFiles = [...new Set([...productionCompose.matchAll(/\.\/(opensandbox\/[^:\s]+):/g)].map(match => match[1]!))];
  assert.ok(mountedFiles.includes("opensandbox/dockerenv"));
  const compat = readFileSync(join(root, "deploy/docker-compose.podman-compat.opensandbox.yml"), "utf8");
  assert.match(compat, /condition: service_started/);
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  assert.match(workflow, /run: pnpm ci:unit:opensandbox-management-probe/);
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  assert.equal(scripts["ci:unit:opensandbox-management-probe"], "python3 deploy/opensandbox/management-health.test.py");
});

test("OpenSandbox production overlay is the default real deploy path", () => {
  const overlay = readFileSync(join(root, "deploy/docker-compose.opensandbox.prod.yml"), "utf8");
  const deploySh = readFileSync(join(root, "deploy/deploy.sh"), "utf8");
  const deployPs1 = readFileSync(join(root, "deploy/deploy.ps1"), "utf8");
  assert.match(overlay, new RegExp(OPENSANDBOX_SERVER_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(overlay, /SANDBOX_PROVIDER: opensandbox/);
  assert.match(overlay, /OPEN_SANDBOX_DOMAIN: \$\{OPEN_SANDBOX_DOMAIN:-opensandbox:8080\}/);
  assert.match(deploySh, /network connect bridge/);
  assert.match(overlay, /OPEN_SANDBOX_HOST_PORT:-18081/);
  assert.match(overlay, /condition: service_healthy/);
  assert.match(overlay, /\/etc\/opensandbox\/management-health\.py/);
  assert.match(overlay, /OPENSANDBOX_SERVER_API_KEY/);
  // #685: business network only; the managed proxy reaches Scheduler over the
  // gateway_upstream socket volume. Full topology lint: compose-network-topology.test.ts.
  assert.match(overlay, /networks: \[deepsonar\]/);
  assert.doesNotMatch(overlay, /sandbox_gateway/);
  const prodCompose = readFileSync(join(root, "deploy/docker-compose.prod.yml"), "utf8");
  assert.match(prodCompose, /networks: \[deepsonar\]\n/);
  assert.doesNotMatch(prodCompose, /sandbox_gateway/);
  assert.match(prodCompose, /DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME/);
  assert.match(prodCompose, /#685/);
  assert.doesNotMatch(overlay, /:latest|network_mode:\s*host/);
  assert.doesNotMatch(overlay, /127\.0\.0\.1:8080:8080/);
  assert.match(deploySh, /SANDBOX_PROVIDER:-opensandbox/);
  assert.match(deploySh, /docker-compose.opensandbox.prod.yml/);
  assert.match(deploySh, /up\)[\s\S]*relax_bridge_forward/);
  assert.match(deploySh, /relax_bridge_forward[\s\S]*iptables-legacy -P FORWARD ACCEPT/);
  assert.match(deploySh, /down\/logs\/status\/check\/pull must not/);
  assert.match(deployPs1, /IsNullOrWhiteSpace\(\$env:SANDBOX_PROVIDER\)/);
  assert.match(deployPs1, /docker-compose.opensandbox.prod.yml/);
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const isolate = readFileSync(join(root, "deploy/docker-compose.opensandbox.prod-isolated.yml"), "utf8");
  assert.match(isolate, /name: \$\{OPEN_SANDBOX_POC_GATEWAY_UPSTREAM_VOL:-os-poc-gateway-upstream\}/);
  assert.doesNotMatch(isolate, /deepsonar-gateway-upstream/);
  const hostOverlay = readFileSync(join(root, "deploy/docker-compose.opensandbox.host.yml"), "utf8");
  assert.match(hostOverlay, /SANDBOX_PROVIDER: opensandbox/);
  assert.match(hostOverlay, /DEEPSONAR_GATEWAY_PROXY_UPSTREAM_URL: \$\{DEEPSONAR_GATEWAY_PROXY_UPSTREAM_URL:-http:\/\/host\.docker\.internal:\$\{SCHEDULER_HOST_PORT:-13100\}\/gateway\}/);
  assert.doesNotMatch(hostOverlay, /127\.0\.0\.1:13100\/gateway/);
  assert.match(hostOverlay, /DEEPSONAR_ADMIN_TOKEN: \$\{DEEPSONAR_ADMIN_TOKEN:\?set DEEPSONAR_ADMIN_TOKEN\}/);
  assert.doesNotMatch(hostOverlay, /poc-admin-token/);
  assert.match(hostOverlay, /OPEN_SANDBOX_DOMAIN: \$\{OPEN_SANDBOX_DOMAIN:-127\.0\.0\.1:18081\}/);
  assert.match(hostOverlay, /network_mode: host/);
  assert.match(hostOverlay, /host\.docker\.internal:host-gateway/);
  assert.match(hostOverlay, /BLOB_STORE: s3/);
  assert.match(hostOverlay, /127\.0\.0\.1:\$\{SILO_API_PORT:-19000\}/);
  assert.match(hostOverlay, /^\s+silo:/m);
  assert.match(hostOverlay, /^\s+silo-init:/m);
  assert.match(hostOverlay, /\/var\/run\/docker\.sock/);
  assert.match(hostOverlay, /Dockerfile\.scheduler/);
  assert.match(hostOverlay, /Dockerfile\.web/);
  assert.doesNotMatch(hostOverlay, /container_name:/);
  assert.match(ci, /OpenSandbox production compose merge/);
  assert.match(ci, /published: "18081"/);
  assert.match(ci, /OpenSandbox host overlay gateway upstream/);
  assert.match(ci, /host\.docker\.internal:14100\/gateway/);
  assert.match(ci, /127\.0\.0\.1:13100\/gateway/);
});

test("OpenSandbox Kubernetes overlay pins Kata BatchSandbox and official schema", () => {
  const toml = readFileSync(join(root, "deploy/opensandbox/config.k8s.toml"), "utf8");
  const template = readFileSync(join(root, "deploy/opensandbox/batchsandbox-template.yaml"), "utf8");
  const runtimeClass = readFileSync(join(root, "deploy/opensandbox/runtimeclass-kata.yaml"), "utf8");
  const namespace = readFileSync(join(root, "deploy/opensandbox/namespace.yaml"), "utf8");
  const quota = readFileSync(join(root, "deploy/opensandbox/resourcequota.yaml"), "utf8");
  const kustomization = readFileSync(join(root, "deploy/opensandbox/kustomization.yaml"), "utf8");
  assert.match(toml, /type = "kubernetes"/);
  assert.match(toml, /type = "kata"/);
  assert.match(toml, /k8s_runtime_class = "kata-qemu"/);
  assert.match(toml, /workload_provider = "batchsandbox"/);
  assert.match(toml, /namespace = "deepsonar-opensandbox"/);
  assert.match(toml, /mode = "direct"/);
  assert.doesNotMatch(toml, /(?:^|\s)latest(?:\s|$)|workload_provider = "agent-sandbox"|type = "gvisor"/m);
  assert.match(toml, new RegExp(OPENSANDBOX_EXECD_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(toml, new RegExp(OPENSANDBOX_EGRESS_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(template, /restartPolicy: Never/);
  assert.doesNotMatch(template, /^\s*runtimeClassName:/m);
  assert.match(runtimeClass, /name: kata-qemu/);
  assert.match(runtimeClass, /handler: kata-qemu/);
  assert.match(namespace, /name: deepsonar-opensandbox/);
  assert.match(quota, /kind: ResourceQuota/);
  assert.match(quota, /kind: LimitRange/);
  assert.match(quota, /namespace: deepsonar-opensandbox/);
  assert.match(quota, /pods: "32"/);
  assert.match(quota, /defaultRequest:/);
  assert.match(template, /requests:/);
  assert.match(template, /limits:/);
  assert.match(template, /drop: \["ALL"\]/);
  assert.match(template, /allowPrivilegeEscalation: false/);
  assert.match(kustomization, /namespace\.yaml/);
  assert.match(kustomization, /runtimeclass-kata\.yaml/);
  assert.match(kustomization, /resourcequota\.yaml/);
  assert.match(kustomization, /gateway-service\.yaml/);
  assert.doesNotMatch(kustomization, /batchsandbox-template\.yaml/);
  const gatewayService = readFileSync(join(root, "deploy/opensandbox/gateway-service.yaml"), "utf8");
  assert.match(gatewayService, /name: deepsonar-gateway-proxy/);
  assert.match(gatewayService, /port: 3100/);
  assert.match(gatewayService, /targetPort: 3100/);
  assert.doesNotMatch(gatewayService, /selector:/);
  assert.doesNotMatch(gatewayService, /port: 80/);
  const schedulerDockerfile = readFileSync(join(root, "deploy/Dockerfile.scheduler"), "utf8");
  assert.match(schedulerDockerfile, /KUBECTL_VERSION=v1\.38\.0/);
  assert.match(schedulerDockerfile, /\/usr\/local\/bin\/kubectl/);
  assert.match(schedulerDockerfile, /sha256sum -c/);
  const external = readFileSync(join(root, "deploy/opensandbox/config.k8s.external.toml"), "utf8");
  const k8sCompose = readFileSync(join(root, "deploy/docker-compose.opensandbox.k8s.yml"), "utf8");
  assert.match(external, /type = "kubernetes"/);
  assert.match(external, /type = "kata"/);
  assert.match(external, /k8s_runtime_class = "kata-qemu"/);
  assert.match(external, /kubeconfig_path = "\/etc\/opensandbox\/kubeconfig"/);
  assert.match(external, /port = 18084/);
  assert.match(external, new RegExp(OPENSANDBOX_EXECD_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(external, new RegExp(OPENSANDBOX_EGRESS_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(external, /(?:^|\s)latest(?:\s|$)|workload_provider = "agent-sandbox"|type = "gvisor"/m);
  assert.match(k8sCompose, new RegExp(OPENSANDBOX_K8S_SERVER_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(k8sCompose, /config\.k8s\.external\.toml/);
  assert.match(k8sCompose, /OPEN_SANDBOX_KUBECONFIG/);
  assert.match(k8sCompose, /OPEN_SANDBOX_KUBERNETES=1/);
  assert.match(k8sCompose, /deepsonar-opensandbox-k8s/);
  assert.match(k8sCompose, /OPENSANDBOX_PROBE_PORT: "18084"/);
  assert.match(k8sCompose, /\/etc\/opensandbox\/management-health\.py/);
  assert.doesNotMatch(k8sCompose, /docker\.sock|:latest/);
  assert.doesNotMatch(k8sCompose, /container_name: deepsonar-opensandbox$/m);
  const runtime = readFileSync(join(root, "apps/scheduler/src/runtime.ts"), "utf8");
  assert.match(runtime, /KubernetesSharedAssetsVolumeManager/);
  assert.match(runtime, /OPEN_SANDBOX_KUBECONFIG/);
});

test("OpenSandbox gateway host binding and k8s service port contract", () => {
  const k8sGateway = readFileSync(join(root, "packages/runtime-sandbox/src/kubernetes-gateway.ts"), "utf8");
  const adapter = readFileSync(join(root, "packages/runtime-sandbox/src/opensandbox.ts"), "utf8");
  assert.match(k8sGateway, /OPENSANDBOX_POC_KATA_GATEWAY_SERVICE_IP/);
  assert.match(k8sGateway, /port: 3100/);
  assert.match(k8sGateway, /targetPort: 3100/);
  assert.doesNotMatch(k8sGateway, /port: 80/);
  assert.match(adapter, /\/etc\/hosts/);
  assert.match(adapter, /uid: GATEWAY_HOSTS_ROOT_UID/);
  assert.match(adapter, /bootstrap\.execd\.isolation/);
  assert.match(adapter, /openSandboxCreateExtensions/);
  assert.match(adapter, /injectGatewayHostsViaDockerExec/);
  assert.match(adapter, /method=docker-exec|docker-exec/);
  assert.match(adapter, /GatewayHostsBindError/);
});

test("OpenSandbox adapter does not import Agentbox SDK types", () => {
  const adapter = readFileSync(join(root, "packages/runtime-sandbox/src/opensandbox.ts"), "utf8");
  const shared = readFileSync(join(root, "packages/runtime-sandbox/src/runtime-shared.ts"), "utf8");
  const agent = readFileSync(join(root, "packages/runtime-sandbox/src/runtime-agent.ts"), "utf8");
  const gateway = readFileSync(join(root, "packages/runtime-sandbox/src/runtime-gateway.ts"), "utf8");
  const docker = readFileSync(join(root, "packages/runtime-sandbox/src/runtime-docker.ts"), "utf8");
  assert.doesNotMatch(adapter, /from ["']\.\/agentbox\.js["']/);
  assert.doesNotMatch(adapter, /from ["']agentbox-sdk["']/);
  assert.doesNotMatch(agent, /from ["']\.\/agentbox\.js["']/);
  assert.doesNotMatch(agent, /from ["']agentbox-sdk["']/);
  assert.doesNotMatch(gateway, /from ["']\.\/agentbox\.js["']/);
  assert.doesNotMatch(gateway, /from ["']agentbox-sdk["']/);
  assert.doesNotMatch(docker, /from ["']\.\/agentbox\.js["']/);
  assert.doesNotMatch(docker, /from ["']agentbox-sdk["']/);
  assert.match(docker, /export async function readDockerWorkspaceFile/);
  assert.match(docker, /export async function writeDockerHumanInboxFile/);
  const assetsIntegration = readFileSync(join(root, "packages/runtime-sandbox/src/shared-assets-volume.integration.test.ts"), "utf8");
  assert.doesNotMatch(assetsIntegration, /from ["']\.\/agentbox\.js["']/);
  assert.match(assetsIntegration, /from ["']\.\/runtime-docker\.js["']/);
  assert.match(adapter, /from ["']\.\/runtime-shared\.js["']/);
  assert.match(adapter, /inspectPreparedSharedAssetsVolume/);
  assert.match(adapter, /assertSharedAssetsVolumeOwnership/);
  assert.match(agent, /export async function runRealAgent/);
  assert.match(shared, /export const SHARED_ASSETS_MOUNT_PATH/);
  assert.match(shared, /export function parseToolManifest/);
});

test("real runner is OpenSandbox only and Agentbox is deleted", () => {
  const barrel = readFileSync(join(root, "packages/runtime-sandbox/src/index.ts"), "utf8");
  const runtime = readFileSync(join(root, "apps/scheduler/src/runtime.ts"), "utf8");
  const pkg = JSON.parse(readFileSync(join(root, "packages/runtime-sandbox/package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    exports?: Record<string, { types?: string; default?: string }>;
  };
  assert.doesNotMatch(barrel, /from ["']\.\/agentbox\.js["']/);
  assert.doesNotMatch(barrel, /AgentboxRunner|createAgentboxRuntimeHost|wrapAgentboxProcess|agentbox-sdk/);
  assert.equal(pkg.exports?.["./agentbox"], undefined);
  assert.equal(pkg.dependencies?.["agentbox-sdk"], undefined);
  assert.doesNotMatch(runtime, /AgentboxRunner|runtime-sandbox\/agentbox/);
  assert.match(runtime, /provider !== ["']opensandbox["']/);
  assert.match(runtime, /kubernetesResources: config\.runtime\.openSandbox\.kubernetes/);
  assert.match(runtime, /KubernetesSharedAssetsVolumeManager/);
  assert.match(runtime, /bindGatewayProxyToKubernetesService/);
  const config = readFileSync(join(root, "apps/scheduler/src/config.ts"), "utf8");
  assert.match(config, /SANDBOX_PROVIDER", "opensandbox"/);
  assert.match(config, /OPEN_SANDBOX_DOMAIN", "127.0.0.1:18081"/);
  assert.match(config, /OPEN_SANDBOX_KUBERNETES/);
  assert.match(runtime, /createWorkerPlaneOpenSandboxClient/);
});

test("worker-join compose keeps server-proxy and does not change single-host prod overlay", () => {
  const worker = readFileSync(join(root, "deploy/docker-compose.worker.yml"), "utf8");
  const deploySh = readFileSync(join(root, "deploy/deploy.sh"), "utf8");
  const deployPs1 = readFileSync(join(root, "deploy/deploy.ps1"), "utf8");
  const overlay = readFileSync(join(root, "deploy/docker-compose.opensandbox.prod.yml"), "utf8");
  assert.match(worker, new RegExp(OPENSANDBOX_SERVER_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(worker, /worker-register\.mjs/);
  assert.match(worker, /DEEPSONAR_CONTROL_PLANE/);
  assert.match(worker, /DEEPSONAR_WORKER_BOOTSTRAP_TOKEN/);
  assert.match(worker, /DEEPSONAR_WORKER_ENDPOINT/);
  assert.match(worker, /worker-agent-state/);
  const register = readFileSync(join(root, "deploy/worker-register.mjs"), "utf8");
  assert.match(register, /DEEPSONAR_WORKER_TOKEN_FILE/);
  assert.match(register, /WORKER_NODE_EXISTS/);
  assert.match(register, /reuse the persisted node token with the current generation credentials for re-enrollment/);
  assert.doesNotMatch(register, /DELETE \/workers\//);
  const heartbeatFn = register.match(/async function heartbeat\([\s\S]*?\n\}/);
  assert.ok(heartbeatFn);
  assert.doesNotMatch(heartbeatFn[0], /\bendpoint\b/);
  assert.doesNotMatch(worker, /:latest|network_mode:\s*host/);
  assert.match(overlay, /OPEN_SANDBOX_DOMAIN: \$\{OPEN_SANDBOX_DOMAIN:-opensandbox:8080\}/);
  assert.match(deploySh, /worker-join/);
  assert.match(deploySh, /docker-compose.worker.yml/);
  assert.match(deploySh, /--control-plane/);
  assert.match(deployPs1, /worker-join/);
  assert.match(deployPs1, /docker-compose.worker.yml/);
});

test("OpenSandbox config schema gate is wired into unit and CI gates (#583)", () => {
  const pkg = readFileSync(join(root, "package.json"), "utf8");
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const gate = readFileSync(join(root, "packages/runtime-sandbox/src/opensandbox-config-schema-gate.ts"), "utf8");
  assert.match(pkg, /ci:gate:opensandbox-config-schema/);
  assert.match(pkg, /opensandbox-config-schema-gate\.test\.ts/);
  // Dedicated workflow step needs `workflow` token scope; gate still runs via runtime-sandbox unit.
  assert.match(ci, /pnpm ci:unit:runtime-sandbox/);
  assert.match(gate, /load_config\("\/etc\/opensandbox\/config\.toml"\)/);
  assert.match(gate, /OPENSANDBOX_SERVER_IMAGE|pinnedOpenSandboxServerImage/);
  assert.match(gate, /--network[\s\S]*none/);
  assert.doesNotMatch(gate, /\/var\/run\/docker\.sock/);
  assert.match(gate, /No docker\.sock/);
  assert.match(gate, /OPENSANDBOX_SCHEMA_GATE_REQUIRED|schemaGateRequiredInThisEnvironment/);
});

test("OpenSandbox egress Dockerfile FROM base and config fixtures stay aligned with opensandbox-version.ts (#1693)", () => {
  const egressDockerfile = readFileSync(join(root, "deploy/Dockerfile.opensandbox-egress"), "utf8");
  const fromMatches = [...egressDockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(fromMatches, [OPENSANDBOX_EGRESS_BASE_IMAGE]);

  const fixtureDir = join(root, "packages/runtime-sandbox/src/fixtures/opensandbox-config");
  for (const name of [
    "docker-gateway-missing-block.toml",
    "k8s-gateway-missing-address.toml",
    "k8s-gateway-missing-route-mode.toml",
    "k8s-gateway-valid.toml",
  ]) {
    const content = readFileSync(join(fixtureDir, name), "utf8");
    assert.match(content, new RegExp(OPENSANDBOX_EXECD_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), name);
    if (/^\[egress\]$/m.test(content)) {
      assert.match(content, new RegExp(OPENSANDBOX_EGRESS_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), name);
    }
  }
});

test("Clean sandbox warm pool defaults to 2 across config, .env.example, and real/opensandbox compose overlays while allowing 0 opt-out", () => {
  const envExample = readFileSync(join(root, "deploy/.env.example"), "utf8");
  assert.match(envExample, /^DEEPSONAR_SANDBOX_WARM_POOL_SIZE=2$/m);
  assert.match(envExample, /^DEEPSONAR_SANDBOX_WARM_POOL_IDLE_TTL_SEC=300$/m);

  for (const file of ["deploy/docker-compose.opensandbox.prod.yml", "deploy/docker-compose.real.yml"]) {
    const compose = readFileSync(join(root, file), "utf8");
    assert.match(compose, /DEEPSONAR_SANDBOX_WARM_POOL_SIZE:\s*\$\{DEEPSONAR_SANDBOX_WARM_POOL_SIZE:-2\}/, file);
    assert.match(compose, /DEEPSONAR_SANDBOX_WARM_POOL_IDLE_TTL_SEC:\s*\$\{DEEPSONAR_SANDBOX_WARM_POOL_IDLE_TTL_SEC:-300\}/, file);
  }

  const schedulerConfig = readFileSync(join(root, "apps/scheduler/src/config.ts"), "utf8");
  assert.match(schedulerConfig, /warmPoolSize:\s*boundedNonNegativeInt\("DEEPSONAR_SANDBOX_WARM_POOL_SIZE",\s*2,\s*8\)/);
});

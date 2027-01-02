import {
  isGatewayHostsRootRun,
  type OpenSandboxClient,
  type OpenSandboxCreateInput,
  type OpenSandboxRunOptions,
  type OpenSandboxSession,
} from "./opensandbox.js";
import { OPENSANDBOX_EXECD_IMAGE } from "./opensandbox-version.js";

export function dockerSecurity(id: string) {
  return {
    Name: `/sandbox-${id}`, State: { Running: true }, AppArmorProfile: "docker-default",
    HostConfig: { Privileged: false, NetworkMode: "none", PidMode: "", IpcMode: "private", CapDrop: ["ALL"], CapAdd: null, SecurityOpt: ["no-new-privileges"] },
  };
}

export function kubernetesSecurity(id: string, overrides: object = {}) {
  return { items: [{
    metadata: { labels: { "opensandbox.io/id": id } },
    // 合规样本表达宿主要求；固定上游生成的特权配置另作拒绝反例。
    spec: { runtimeClassName: "kata-qemu",
      volumes: [{ name: "opensandbox-bin", emptyDir: {} }],
      initContainers: [{
        name: "execd-installer", image: OPENSANDBOX_EXECD_IMAGE,
        volumeMounts: [{ name: "opensandbox-bin", mountPath: "/opt/opensandbox" }],
        securityContext: { privileged: false, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
      }],
      containers: [
      { name: "egress" },
      { name: "sandbox", securityContext: {
        allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: ["SYS_ADMIN"] },
        seccompProfile: { type: "Unconfined" }, appArmorProfile: { type: "Unconfined" }, ...overrides,
      } },
    ] },
    status: { containerStatuses: [{ name: "sandbox", state: { running: {} } }] },
  }] };
}

export function fakeSession(id = "sbx-1"): OpenSandboxSession & {
  commands: string[];
  runs: Array<{ command: string; options?: OpenSandboxRunOptions }>;
  files: Array<{ path: string; bytes: number }>;
} {
  const commands: string[] = [];
  const runs: Array<{ command: string; options?: OpenSandboxRunOptions }> = [];
  const files: Array<{ path: string; bytes: number }> = [];
  return {
    id,
    commands,
    runs,
    files,
    async inspectSecurity(backend) {
      return backend === "kubernetes" ? kubernetesSecurity(id) : dockerSecurity(id);
    },
    async run(command, options) {
      commands.push(command);
      runs.push({ command, options });
      if (command.includes(">>") && command.includes("/etc/hosts") && !isGatewayHostsRootRun(options)) {
        return { exitCode: 1, stdout: "", stderr: "Permission denied" };
      }
      if (command.includes("tool-manifest.json") && command.includes("cat ")) {
        return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" };
      }
      if (command.includes("sha256sum")) return { exitCode: 0, stdout: "aa".repeat(32), stderr: "" };
      if (command === "true") return { exitCode: 0, stdout: "", stderr: "" };
      if (command.includes("getent hosts") || (command.includes("grep -F") && command.includes("/etc/hosts") && !command.includes(">>"))) {
        return { exitCode: 0, stdout: "172.19.0.9\tdeepsonar-gateway-proxy\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runAsync(command) {
      commands.push(command);
      return {
        async write() {},
        async closeStdin() {},
        async kill() {},
        async resize() {},
        async *[Symbol.asyncIterator]() {},
      };
    },
    async writeFile(destPath, content) {
      files.push({ path: destPath, bytes: typeof content === "string" ? Buffer.byteLength(content) : content.byteLength });
    },
    async readFile() {
      return Buffer.from("ok");
    },
    async getState() {
      return "Running";
    },
    async kill() {},
    async close() {},
  };
}

export function fakeClient(session = fakeSession()): OpenSandboxClient & { created: OpenSandboxCreateInput[]; listed: number; session: ReturnType<typeof fakeSession> } {
  const created: OpenSandboxCreateInput[] = [];
  return {
    session,
    created,
    listed: 0,
    async create(input) {
      created.push(input);
      return session;
    },
    async connect(id) {
      return id === session.id ? session : undefined;
    },
    async list() {
      this.listed += 1;
      return [{ resourceId: session.id, jobId: "11111111-1111-4111-8111-111111111111", attemptId: "22222222-2222-4222-8222-222222222222", state: "Running" }];
    },
  };
}

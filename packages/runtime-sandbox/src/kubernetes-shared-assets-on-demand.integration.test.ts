/**
 * 提案 #1668 反例 10 / 20 与 ADR-0033 §7：
 * 真实 Kubernetes（GitHub Actions 单节点 kind 集群）下的「发布子树只读挂载隔离与来宾首次可见性」实证（mount-isolation probe）。
 *
 * 诚实范围边界：
 * - 本测试验证真实 kind 集群中带受管/Job/代际标签的 PVC、同节点宿主 seeder Pod 与来宾 Pod
 *   （`subPath: published` + `readOnly: true` 挂载 `/workspace/.deepsonar/shared`）的隔离语义：
 *   兄弟 `staging/` 与 `host-meta/` 在来宾 Pod 内不可见、挂载点只读不可写、不重启来宾 Pod 下同 PVC 硬链接
 *   实时首次曝光与不可覆盖，以及双代际 PVC 隔离与重复幂等清理；
 * - 本测试不以局部布尔量或静态断言冒充 `#1734` 三层归属链（`publishFrozenAssetOnce` /
 *   `reconcilePendingPublish`）与阶段 C 数据库撤权事务交错验收；真实交付原语、授权撤权交错与
 *   `job_attempt_effects` 禁重放对账待 `#1734` 与阶段 C PR 合入 `main` 后并网实证。
 *
 * 运行前提：RUN_K8S_SHARED_ASSETS_TEST=1 且 KUBECONFIG 指向真实 Kubernetes（kind）集群。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { readDefaultStorageClass } from "./kubernetes-shared-assets-volume.js";
import {
  DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
  SHARED_ASSETS_GENERATION_LABEL,
} from "./shared-assets-volume.js";
import {
  SHARED_ASSETS_JOB_LABEL,
  SHARED_ASSETS_MOUNT_PATH,
  SHARED_ASSETS_VOLUME_LABEL,
} from "./runtime-shared.js";

const execFileP = promisify(execFile);
const enabled = process.env.RUN_K8S_SHARED_ASSETS_TEST === "1";

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function kubectl(args: string[]): Promise<string> {
  const { stdout } = await execFileP("kubectl", args, {
    env: process.env,
    timeout: 90_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

async function applyYaml(dir: string, filename: string, content: string): Promise<void> {
  const filePath = path.join(dir, filename);
  await writeFile(filePath, content, "utf8");
  await kubectl(["apply", "-f", filePath]);
}

async function waitPodRunning(namespace: string, podName: string, timeoutMs = 120_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const raw = await kubectl(["get", "pod", podName, "-n", namespace, "-o", "json"]);
    const pod = JSON.parse(raw) as { status?: { phase?: string }; spec?: { nodeName?: string } };
    if (pod.status?.phase === "Running" && pod.spec?.nodeName) {
      return pod.spec.nodeName;
    }
    if (pod.status?.phase === "Failed") {
      const desc = await kubectl(["describe", "pod", podName, "-n", namespace]).catch(() => "");
      throw new Error(`Pod ${podName} entered Failed phase:\n${desc}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const desc = await kubectl(["describe", "pod", podName, "-n", namespace]).catch(() => "");
  throw new Error(`Timed out waiting for pod ${podName} to be Running:\n${desc}`);
}

async function execPod(namespace: string, podName: string, script: string): Promise<string> {
  return kubectl(["exec", "-n", namespace, podName, "--", "/bin/sh", "-eu", "-c", script]);
}

test(
  "Kubernetes(kind) 挂载隔离实证：subPath=published 只读隔离、兄弟 staging 不可见、硬链接实时曝光、不可覆盖与双代际 PVC 清理（反例 10/20）",
  { skip: enabled ? false : "set RUN_K8S_SHARED_ASSETS_TEST=1" },
  async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-k8s-ondemand-"));
    const shortId = randomUUID().slice(0, 8);
    const namespace = `ds-assets-k8s-${shortId}`;
    const jobId = randomUUID();
    const gen1 = randomUUID();
    const gen2 = randomUUID();
    const pvc1 = `deepsonar-assets-g${gen1.replaceAll("-", "")}`;
    const pvc2 = `deepsonar-assets-g${gen2.replaceAll("-", "")}`;
    const seederPod = `seeder-${shortId}`;
    const guestPod = `guest-${shortId}`;

    try {
      const storageClasses = JSON.parse(await kubectl(["get", "storageclass", "-o", "json"])) as unknown;
      const storageClassName = readDefaultStorageClass(storageClasses);

      await kubectl(["create", "namespace", namespace]);

      // 1. 创建两代受管 PVC（带完整受管/Job/代际标签）
      for (const [pvcName, generation] of [
        [pvc1, gen1],
        [pvc2, gen2],
      ] as const) {
        await applyYaml(
          tempDir,
          `${pvcName}.yaml`,
          `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${pvcName}
  namespace: ${namespace}
  labels:
    ${SHARED_ASSETS_VOLUME_LABEL}: "true"
    ${SHARED_ASSETS_JOB_LABEL}: "${jobId}"
    ${SHARED_ASSETS_GENERATION_LABEL}: "${generation}"
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: ${storageClassName}
  resources:
    requests:
      storage: 64Mi
`,
        );
      }

      // 2. 启动宿主侧 seeder Pod（挂载 gen2 PVC 根 /vol）并初始化 published/、staging/、host-meta/
      await applyYaml(
        tempDir,
        `${seederPod}.yaml`,
        `apiVersion: v1
kind: Pod
metadata:
  name: ${seederPod}
  namespace: ${namespace}
spec:
  restartPolicy: Never
  containers:
    - name: seeder
      image: ${DEFAULT_SHARED_ASSETS_HELPER_IMAGE}
      imagePullPolicy: IfNotPresent
      command: ["/bin/sh", "-c", "sleep 300"]
      volumeMounts:
        - name: assets-root
          mountPath: /vol
  volumes:
    - name: assets-root
      persistentVolumeClaim:
        claimName: ${pvc2}
`,
      );
      const nodeName = await waitPodRunning(namespace, seederPod);

      await execPod(
        namespace,
        seederPod,
        [
          "mkdir -p /vol/published /vol/staging /vol/host-meta",
          "printf 'host-only-k8s-staging-probe\\n' > /vol/staging/secret-staging.tmp",
          `printf '{"schema":1,"jobId":"${jobId}","volumeGeneration":"${gen2}"}\\n' > /vol/host-meta/volume-meta.json`,
          "printf '{\"version\":2,\"readonly\":true,\"initial_delivered\":[]}\\n' > /vol/published/catalog.json",
        ].join(" && "),
      );

      // 3. 在同一节点启动来宾 Pod：严格通过 subPath=published + readOnly=true 挂载至 /workspace/.deepsonar/shared
      await applyYaml(
        tempDir,
        `${guestPod}.yaml`,
        `apiVersion: v1
kind: Pod
metadata:
  name: ${guestPod}
  namespace: ${namespace}
spec:
  nodeName: ${nodeName}
  restartPolicy: Never
  containers:
    - name: guest
      image: ${DEFAULT_SHARED_ASSETS_HELPER_IMAGE}
      imagePullPolicy: IfNotPresent
      command: ["/bin/sh", "-c", "sleep 300"]
      volumeMounts:
        - name: shared-assets
          mountPath: ${SHARED_ASSETS_MOUNT_PATH}
          subPath: published
          readOnly: true
  volumes:
    - name: shared-assets
      persistentVolumeClaim:
        claimName: ${pvc2}
        readOnly: true
`,
      );
      await waitPodRunning(namespace, guestPod);

      // 核对集群实际 Pod 挂载规范满足 ADR-0033 §7.1
      const guestSpec = JSON.parse(await kubectl(["get", "pod", guestPod, "-n", namespace, "-o", "json"])) as {
        spec: {
          containers: Array<{
            volumeMounts: Array<{ name: string; mountPath: string; subPath?: string; readOnly?: boolean }>;
          }>;
          volumes: Array<{ name: string; persistentVolumeClaim?: { claimName: string; readOnly?: boolean } }>;
        };
      };
      const sharedMounts = guestSpec.spec.containers[0]!.volumeMounts.filter(
        (m) => m.mountPath === SHARED_ASSETS_MOUNT_PATH,
      );
      assert.equal(sharedMounts.length, 1);
      assert.equal(sharedMounts[0]!.subPath, "published");
      assert.equal(sharedMounts[0]!.readOnly, true);
      const sharedVol = guestSpec.spec.volumes.find((v) => v.name === sharedMounts[0]!.name);
      assert.equal(sharedVol?.persistentVolumeClaim?.claimName, pvc2);
      assert.equal(sharedVol?.persistentVolumeClaim?.readOnly, true);

      // 4. 来宾 Pod 初始观测：兄弟 staging 与 host-meta 完全不可见、挂载点只读不可写
      const initialCheck = await execPod(
        namespace,
        guestPod,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/catalog.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/staging/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../staging/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../host-meta/volume-meta.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/.staging`,
          `if echo tamper > ${SHARED_ASSETS_MOUNT_PATH}/tamper.txt 2>/dev/null; then exit 91; fi`,
          "echo K8S_INITIAL_ISOLATION_OK",
        ].join(" && "),
      );
      assert.match(initialCheck, /K8S_INITIAL_ISOLATION_OK/);

      // 5. 宿主 seeder 在同 PVC staging 写入无敏感内容合成文件并硬链接曝光至 published/
      const ordersPayload = '{"openapi":"3.1.0","info":{"title":"K8s Synthetic Orders","version":"3.0.0"},"paths":{}}';
      const ordersSha = sha256Hex(ordersPayload);
      await execPod(
        namespace,
        seederPod,
        [
          `printf '%s' '${ordersPayload}' > /vol/staging/orders.tmp`,
          "mkdir -p /vol/published/project",
          "ln /vol/staging/orders.tmp /vol/published/project/orders.openapi.json",
          "rm /vol/staging/orders.tmp",
        ].join(" && "),
      );

      // 不重启来宾 Pod，直接通过 kubectl exec 观测文件首次可见且字节与摘要精确一致
      const guestObserved = await execPod(
        namespace,
        guestPod,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/unused-candidate.bin`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/staging/secret-staging.tmp`,
        ].join(" && "),
      );
      assert.equal(sha256Hex(guestObserved), ordersSha);

      // 不可覆盖验证：宿主以同路径再次硬链接必失败，来宾侧文件保持原内容
      const overwriteResult = await execPod(
        namespace,
        seederPod,
        [
          "printf 'tampered-v2' > /vol/staging/overwrite.tmp",
          "if ln /vol/staging/overwrite.tmp /vol/published/project/orders.openapi.json 2>/dev/null; then echo OVERWRITE_SHOULD_FAIL; exit 92; fi",
          "rm /vol/staging/overwrite.tmp",
          "echo NO_OVERWRITE_OK",
        ].join(" && "),
      );
      assert.match(overwriteResult, /NO_OVERWRITE_OK/);
      const guestUnchanged = await execPod(
        namespace,
        guestPod,
        `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
      );
      assert.equal(sha256Hex(guestUnchanged), ordersSha);

      // 6. 写前中止清理验证：未链接至 published/ 的暂存文件清理后对来宾不可见
      await execPod(
        namespace,
        seederPod,
        [
          "printf 'synthetic-k8s-aborted-stage' > /vol/staging/aborted.tmp",
          "rm /vol/staging/aborted.tmp",
        ].join(" && "),
      );
      const abortedObs = await execPod(
        namespace,
        guestPod,
        `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/aborted.txt && echo K8S_ABORTED_INVISIBLE_OK`,
      );
      assert.match(abortedObs, /K8S_ABORTED_INVISIBLE_OK/);

      // 7. 双代际 PVC 隔离与重复幂等清理：删除 gen1 不影响正在挂载 gen2 的来宾 Pod
      await kubectl(["delete", "pvc", pvc1, "-n", namespace, "--ignore-not-found=true"]);
      assert.equal(
        sha256Hex(await execPod(namespace, guestPod, `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`)),
        ordersSha,
      );

      // 销毁 Pod 后清理 gen2 PVC 并验证重复清理幂等成功
      await kubectl(["delete", "pod", guestPod, seederPod, "-n", namespace, "--wait=true", "--ignore-not-found=true"]);
      await kubectl(["delete", "pvc", pvc2, "-n", namespace, "--wait=true"]);
      await kubectl(["delete", "pvc", pvc2, "-n", namespace, "--ignore-not-found=true"]);
      const remaining = JSON.parse(
        await kubectl(["get", "pvc", "-n", namespace, "-l", `${SHARED_ASSETS_JOB_LABEL}=${jobId}`, "-o", "json"]),
      ) as { items: unknown[] };
      assert.equal(remaining.items.length, 0);
    } finally {
      await kubectl(["delete", "namespace", namespace, "--ignore-not-found=true", "--wait=false"]).catch(() => undefined);
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);

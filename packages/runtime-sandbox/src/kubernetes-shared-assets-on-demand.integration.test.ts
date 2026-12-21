/**
 * 提案 #1668 反例 10 / 20 与 ADR-0033 §7：
 * 真实 Kubernetes（GitHub Actions 单节点 kind 集群）下的「发布子树只读挂载隔离与来宾首次可见性」实证。
 *
 * 诚实范围边界：
 * - 本测试直接调用已合入 main 的 `#1734` Kubernetes 准入原语（`onDemandSharedAssetsVolumeName`、
 *   `buildKubernetesOnDemandMountSpec`、`assertKubernetesOnDemandPodMount`），验证真实 kind 集群中
 *   带受管/Job/代际标签的 PVC、同节点宿主 seeder Pod 与来宾 Pod（`subPath: published` + `readOnly: true`
 *   挂载 `/workspace/.deepsonar/shared`）的隔离语义：未证实 `subPath` 能力时 fail closed 拒绝、真实集群
 *   Pod/PVC JSON 通过 `assertKubernetesOnDemandPodMount` 校验、兄弟 `staging/` 与 `host-meta/` 在来宾 Pod
 *   内不可见、挂载点只读不可写、不重启来宾 Pod 下同 PVC 硬链接实时首次曝光与不可覆盖，以及双代际 PVC 隔离与
 *   重复幂等清理；
 * - Scheduler 控制面 `request_shared_asset` 授权撤权交错与 `job_attempt_effects` 禁重放对账待阶段 C
 *   控制面 PR（#1739）合入 `main` 后并网实证；生产多节点存储类与 S3 慢存储另须独立生产前环境取得证据。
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
import { DEFAULT_SHARED_ASSETS_HELPER_IMAGE } from "./shared-assets-volume.js";
import { SHARED_ASSETS_JOB_LABEL, SHARED_ASSETS_MOUNT_PATH } from "./runtime-shared.js";
import {
  OnDemandVolumeAdmissionError,
  SHARED_ASSETS_HOST_META_SUBDIR,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  SHARED_ASSETS_STAGING_SUBDIR,
  assertKubernetesOnDemandPodMount,
  buildKubernetesOnDemandMountSpec,
  onDemandSharedAssetsVolumeName,
} from "./shared-assets-on-demand-volume.js";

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
  "Kubernetes(kind) 实证（#1734 准入原语）：subPath=published 只读隔离、兄弟 staging 不可见、硬链接曝光与双代际 PVC 清理（反例 10/20）",
  { skip: enabled ? false : "set RUN_K8S_SHARED_ASSETS_TEST=1" },
  async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-k8s-ondemand-"));
    const shortId = randomUUID().slice(0, 8);
    const namespace = `ds-assets-k8s-${shortId}`;
    const jobId = randomUUID();
    const gen1 = randomUUID();
    const gen2 = randomUUID();
    const pvc1 = onDemandSharedAssetsVolumeName(gen1);
    const pvc2 = onDemandSharedAssetsVolumeName(gen2);
    const seederPod = `seeder-${shortId}`;
    const guestPod = `guest-${shortId}`;

    // 0. 声明式准入 fail closed 校验：无候选不建 PVC；未证实 subPath 支持必拒
    assert.equal(
      buildKubernetesOnDemandMountSpec({
        jobId,
        volumeGeneration: gen2,
        candidateCount: 0,
        onDemandEnabled: true,
        runtimeSupportsSubPath: true,
      }),
      null,
    );
    assert.throws(
      () => buildKubernetesOnDemandMountSpec({
        jobId,
        volumeGeneration: gen2,
        candidateCount: 1,
        onDemandEnabled: true,
        runtimeSupportsSubPath: false,
      }),
      (err: unknown) => err instanceof OnDemandVolumeAdmissionError && err.code === "RUNTIME_SUBPATH_UNSUPPORTED",
    );

    const mountSpec1 = buildKubernetesOnDemandMountSpec({
      jobId,
      volumeGeneration: gen1,
      candidateCount: 1,
      onDemandEnabled: true,
      runtimeSupportsSubPath: true,
    });
    const mountSpec2 = buildKubernetesOnDemandMountSpec({
      jobId,
      volumeGeneration: gen2,
      candidateCount: 2,
      initialFileCount: 0,
      onDemandEnabled: true,
      runtimeSupportsSubPath: true,
    });
    assert.ok(mountSpec1 && mountSpec2);

    try {
      const storageClasses = JSON.parse(await kubectl(["get", "storageclass", "-o", "json"])) as unknown;
      const storageClassName = readDefaultStorageClass(storageClasses);

      await kubectl(["create", "namespace", namespace]);

      // 1. 创建两代受管 PVC（直接使用 #1734 生成的受管/Job/代际标签）
      for (const [pvcName, labels] of [
        [pvc1, mountSpec1.pvcLabels],
        [pvc2, mountSpec2.pvcLabels],
      ] as const) {
        const labelYaml = Object.entries(labels)
          .map(([key, value]) => `    ${key}: "${value}"`)
          .join("\n");
        await applyYaml(
          tempDir,
          `${pvcName}.yaml`,
          `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${pvcName}
  namespace: ${namespace}
  labels:
${labelYaml}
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
          `mkdir -p /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR} /vol/${SHARED_ASSETS_STAGING_SUBDIR} /vol/${SHARED_ASSETS_HOST_META_SUBDIR}`,
          `printf 'host-only-k8s-staging-probe\\n' > /vol/${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `printf '{"schema":1,"jobId":"${jobId}","volumeGeneration":"${gen2}"}\\n' > /vol/${SHARED_ASSETS_HOST_META_SUBDIR}/volume-meta.json`,
          `printf '{"version":2,"readonly":true,"initial_delivered":[]}\\n' > /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR}/catalog.json`,
        ].join(" && "),
      );

      // 3. 在同一节点启动来宾 Pod：直接使用 #1734 生成的 volume 与 volumeMount（subPath=published + readOnly=true）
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
        - name: ${mountSpec2.volumeMount.name}
          mountPath: ${mountSpec2.volumeMount.mountPath}
          subPath: ${mountSpec2.volumeMount.subPath}
          readOnly: ${mountSpec2.volumeMount.readOnly}
  volumes:
    - name: ${mountSpec2.volume.name}
      persistentVolumeClaim:
        claimName: ${mountSpec2.volume.persistentVolumeClaim.claimName}
        readOnly: ${mountSpec2.volume.persistentVolumeClaim.readOnly}
`,
      );
      await waitPodRunning(namespace, guestPod);

      // 使用 #1734 assertKubernetesOnDemandPodMount 校验真实集群 Pod spec 与 PVC metadata
      const [guestSpec, pvc2Obj] = await Promise.all([
        kubectl(["get", "pod", guestPod, "-n", namespace, "-o", "json"]).then(
          (raw) => JSON.parse(raw) as {
            spec: {
              containers: Array<{ volumeMounts: Array<Record<string, unknown>> }>;
              volumes: Array<Record<string, unknown>>;
            };
          },
        ),
        kubectl(["get", "pvc", pvc2, "-n", namespace, "-o", "json"]).then(
          (raw) => JSON.parse(raw) as { metadata?: { name?: unknown; labels?: unknown } },
        ),
      ]);
      assertKubernetesOnDemandPodMount(
        {
          volumes: guestSpec.spec.volumes,
          volumeMounts: guestSpec.spec.containers[0]!.volumeMounts,
          pvc: pvc2Obj,
        },
        { jobId, volumeGeneration: gen2, claimName: pvc2 },
      );

      // 否定对照：剥离真实 Pod volumeMount 的 subPath 时，准入校验必须抛出 VOLUME_ROOT_EXPOSED
      assert.throws(
        () => assertKubernetesOnDemandPodMount(
          {
            volumes: guestSpec.spec.volumes,
            volumeMounts: guestSpec.spec.containers[0]!.volumeMounts.map((item) => {
              const copy = { ...item };
              delete copy.subPath;
              return copy;
            }),
            pvc: pvc2Obj,
          },
          { jobId, volumeGeneration: gen2, claimName: pvc2 },
        ),
        (err: unknown) => err instanceof OnDemandVolumeAdmissionError && err.code === "VOLUME_ROOT_EXPOSED",
      );

      // 4. 来宾 Pod 初始观测：兄弟 staging 与 host-meta 完全不可见、挂载点只读不可写
      const initialCheck = await execPod(
        namespace,
        guestPod,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/catalog.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../${SHARED_ASSETS_HOST_META_SUBDIR}/volume-meta.json`,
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
          `printf '%s' '${ordersPayload}' > /vol/${SHARED_ASSETS_STAGING_SUBDIR}/orders.tmp`,
          `mkdir -p /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR}/project`,
          `ln /vol/${SHARED_ASSETS_STAGING_SUBDIR}/orders.tmp /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR}/project/orders.openapi.json`,
          `rm /vol/${SHARED_ASSETS_STAGING_SUBDIR}/orders.tmp`,
        ].join(" && "),
      );

      // 不重启来宾 Pod，直接通过 kubectl exec 观测文件首次可见且字节与摘要精确一致
      const guestObserved = await execPod(
        namespace,
        guestPod,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/unused-candidate.bin`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
        ].join(" && "),
      );
      assert.equal(sha256Hex(guestObserved), ordersSha);

      // 不可覆盖验证：宿主以同路径再次硬链接必失败，来宾侧文件保持原内容
      const overwriteResult = await execPod(
        namespace,
        seederPod,
        [
          `printf 'tampered-v2' > /vol/${SHARED_ASSETS_STAGING_SUBDIR}/overwrite.tmp`,
          `if ln /vol/${SHARED_ASSETS_STAGING_SUBDIR}/overwrite.tmp /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR}/project/orders.openapi.json 2>/dev/null; then echo OVERWRITE_SHOULD_FAIL; exit 92; fi`,
          `rm /vol/${SHARED_ASSETS_STAGING_SUBDIR}/overwrite.tmp`,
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
          `printf 'synthetic-k8s-aborted-stage' > /vol/${SHARED_ASSETS_STAGING_SUBDIR}/aborted.tmp`,
          `rm /vol/${SHARED_ASSETS_STAGING_SUBDIR}/aborted.tmp`,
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

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { BrokerDevice } from "./device.js";

/**
 * 设备准入登记表（#505 阶段 1 / a-lite）。
 *
 * 平台是「哪台设备可用」的权威：Scheduler 用 `PUT /rig/devices` 把期望集合整集替换进来。
 * broker 自身不持数据库、不持长期凭据；状态落在 rig 本地文件里，重启续用；
 * 文件缺失或损坏时按从未同步处理，只允许显式配置的设备。
 *
 * 与 rig 侧 env 上限的关系（`snapshot().mode` 可自查）：
 *   1. 从未 push（`env-legacy`）：只允许 `DEVICE_BROKER_ALLOWED_KEYS` 中的设备，空则全部拒绝；
 *   2. push 过且 `ALLOWED_KEYS` 非空（`platform-and-ceiling`）：生效集合 = 平台集合 ∩ env 上限
 *      （rig 主人保留否决权）；
 *   3. push 过且 `ALLOWED_KEYS` 为空：`DEVICE_BROKER_TRUST_PLATFORM=1` 才用平台集合（`platform`），
 *      否则一律不可用（`deny-all`）——防止平台在未获授权时借用 rig。
 */

export const ExpectedDevice = z.object({
  key: z.string().min(1).max(200),
  // 只有显式 null 表示共享，历史快照缺少归属时不能推断为共享池。
  project_id: z.string().min(1).max(200).nullable(),
  transport: z.enum(["adb", "hdc"]),
  model: z.string().max(120).nullish(),
  enabled: z.boolean().optional(),
}).strict();
export type ExpectedDevice = z.infer<typeof ExpectedDevice>;

export type RegistrySnapshot = {
  revision: number;
  pushedAt: string | null;
  devices: ExpectedDevice[];
  mode: RegistryMode;
};

export type RegistryMode =
  | "env-legacy"
  | "platform-and-ceiling"
  | "platform"
  | "deny-all";

export type ApplyOutcome =
  | { ok: true; snapshot: RegistrySnapshot }
  | { ok: false; reason: "revision_regression" };

function normalize(devices: unknown[]): Map<string, ExpectedDevice> {
  const normalized = new Map<string, ExpectedDevice>();
  for (const entry of devices) {
    const parsed = ExpectedDevice.safeParse(entry);
    if (!parsed.success || parsed.data.enabled === false) continue;
    const device = parsed.data;
    normalized.set(device.key, {
      key: device.key,
      project_id: device.project_id,
      transport: device.transport,
      model: device.model ?? null,
    });
  }
  return normalized;
}

export class DeviceRegistry {
  private revision = 0;
  private pushedAt: string | null = null;
  private pushed = new Map<string, ExpectedDevice>();

  constructor(
    private readonly deps: {
      /** rig 侧硬上限（env）；非空时与平台集合取交集。 */
      ceilingKeys: string[];
      /** rig 是否信任平台集合（仅在没有硬上限时生效）。 */
      trustPlatform: boolean;
      /** 本地状态文件；null 表示不持久化（测试用）。 */
      statePath: string | null;
    },
  ) {}

  /** 启动时读取上一次 push；缺失、损坏或非法时按从未同步处理。 */
  load(): void {
    if (!this.deps.statePath) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.deps.statePath, "utf8"),
      ) as Partial<RegistrySnapshot>;
      if (
        typeof parsed.revision !== "number" ||
        !Number.isFinite(parsed.revision) ||
        parsed.revision < 0
      )
        return;
      if (typeof parsed.pushedAt !== "string") return;
      if (!Array.isArray(parsed.devices)) return;
      this.revision = Math.floor(parsed.revision);
      this.pushedAt = parsed.pushedAt;
      this.pushed = normalize(parsed.devices);
    } catch {
      // 文件不存在、不可读或 JSON 损坏：保持空集合，等待平台重新 push。
      this.revision = 0;
      this.pushedAt = null;
      this.pushed = new Map();
    }
  }

  reconciled(): boolean {
    return this.pushedAt !== null;
  }

  mode(): RegistryMode {
    if (!this.reconciled()) return "env-legacy";
    if (this.deps.ceilingKeys.length > 0) return "platform-and-ceiling";
    return this.deps.trustPlatform ? "platform" : "deny-all";
  }

  snapshot(): RegistrySnapshot {
    return {
      revision: this.revision,
      pushedAt: this.pushedAt,
      devices: [...this.pushed.values()],
      mode: this.mode(),
    };
  }

  /**
   * 整集替换。revision 必须单调递增：相同 revision 视为幂等重放（不改动、返回当前快照），
   * 回退则拒绝，避免网络乱序把旧集合盖到新集合上。
   */
  apply(input: {
    revision: number;
    devices: ExpectedDevice[];
    pushedAt?: string;
    nowMs?: number;
  }): ApplyOutcome {
    if (!Number.isFinite(input.revision) || input.revision < 0) {
      return { ok: false, reason: "revision_regression" };
    }
    const revision = Math.floor(input.revision);
    if (revision < this.revision)
      return { ok: false, reason: "revision_regression" };
    if (revision === this.revision && this.reconciled())
      return { ok: true, snapshot: this.snapshot() };

    this.revision = revision;
    this.pushedAt =
      input.pushedAt ?? new Date(input.nowMs ?? Date.now()).toISOString();
    this.pushed = normalize(input.devices);
    this.persist();
    return { ok: true, snapshot: this.snapshot() };
  }

  /** 列表展示整台 rig，申请和签发复核还须匹配项目归属。 */
  isUsable(device: Pick<BrokerDevice, "key" | "transport">, projectId?: string): boolean {
    const listed = this.deps.ceilingKeys.includes(device.key);
    if (!this.reconciled()) return listed;
    // 空集合也是平台指令，环境名单不能放行平台已移除的设备。
    const expected = this.pushed.get(device.key);
    if (!expected || expected.transport !== device.transport) return false;
    if (projectId !== undefined && expected.project_id !== null && expected.project_id !== projectId) return false;
    return this.mode() === "platform" || listed;
  }

  private persist(): void {
    if (!this.deps.statePath) return;
    try {
      mkdirSync(path.dirname(this.deps.statePath), { recursive: true });
      writeFileSync(
        this.deps.statePath,
        `${JSON.stringify(this.snapshot(), null, 2)}\n`,
        "utf8",
      );
    } catch {
      // 持久化是尽力而为：内存集合仍是本进程的权威，失败由 GET /rig/devices 暴露给平台重推。
    }
  }
}

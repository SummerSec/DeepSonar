import { DeviceRequirement } from "@deepsonar/shared-types";
import { SearchableSelect } from "../SearchableSelect";

export interface TaskDeviceDraft {
  transport: "" | "adb" | "hdc";
  rigId: string;
  key: string;
  roles: string;
}

export const EMPTY_TASK_DEVICE: TaskDeviceDraft = { transport: "", rigId: "", key: "", roles: "test" };

export function parseTaskDevice(draft: TaskDeviceDraft) {
  if (!draft.transport) return { device: undefined, error: null };
  const parsed = DeviceRequirement.safeParse({
    transport: draft.transport,
    ...(draft.rigId.trim() ? { rig_id: draft.rigId.trim() } : {}),
    ...(draft.key.trim() ? { key: draft.key.trim() } : {}),
    roles: [...new Set(draft.roles.split(",").map((role) => role.trim()).filter(Boolean))],
  });
  return parsed.success
    ? { device: parsed.data, error: null }
    : { device: undefined, error: parsed.error.issues[0]?.message ?? "请检查设备需求" };
}

export function TaskDeviceEditor({
  value,
  onChange,
}: {
  value: TaskDeviceDraft;
  onChange: (draft: TaskDeviceDraft) => void;
}) {
  const { error } = parseTaskDevice(value);
  return (
    <div className="ds-field">
      <span className="ds-field-label">设备需求</span>
      <SearchableSelect
        value={value.transport}
        onChange={(transport) => onChange({ ...value, transport: transport as TaskDeviceDraft["transport"] })}
        options={[
          { value: "", label: "无需设备" },
          { value: "hdc", label: "OpenHarmony / HarmonyOS（hdc）" },
          { value: "adb", label: "Android（adb）" },
        ]}
        ariaLabel="设备连接方式"
        placeholder="无需设备"
        clearable={false}
        className="block [&>button]:w-full"
      />
      {value.transport && (
        <>
          <div className="ds-grid-3 mt-2">
            <label className="ds-field">
              <span className="ds-field-meta">设备组</span>
              <input
                value={value.rigId}
                onChange={(event) => onChange({ ...value, rigId: event.target.value })}
                maxLength={32}
                placeholder="默认设备组"
                className="theme-input-surface ds-input"
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-meta">设备标识</span>
              <input
                value={value.key}
                onChange={(event) => onChange({ ...value, key: event.target.value })}
                maxLength={200}
                placeholder="由设备代理分配"
                className="theme-input-surface ds-input"
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-meta">使用角色</span>
              <input
                value={value.roles}
                onChange={(event) => onChange({ ...value, roles: event.target.value })}
                placeholder="test，逗号分隔"
                className="theme-input-surface ds-input"
              />
            </label>
          </div>
          <p className="ds-field-hint">仅匹配角色申请独占设备；项目须开启设备接入并允许出网。</p>
        </>
      )}
      {error && <p role="alert" className="ds-field-error">{error}</p>}
    </div>
  );
}

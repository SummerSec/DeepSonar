import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { DeviceEvent, DeviceLease, DeviceRegistry, DeviceRigPush, DeviceSummary } from "../api";
import { useAuth } from "../auth";
import { FeedbackNotice } from "../FeedbackNotice";
import { ApiRequestError } from "../login-error";
import { useOperationFeedback } from "../use-operation-feedback";
import { canAccessAnyScope } from "../permissions";
import { SearchableSelect } from "../SearchableSelect";
import {
  DEVICE_TRANSPORT_OPTIONS,
  deviceAdmissionLabel,
  deviceCanManage,
  deviceErrorCode,
  deviceRemedyHint,
  deviceRigOptions,
  deviceStatusLabel,
  deviceStatusTone,
  formatRigPushes,
  leaseIsActive,
  leaseStateLabel,
  rigAdmissionLine,
  rigAdmissionSummary,
} from "../devices";
import {
  DataTable,
  EmptyState,
  PageHeader,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  formatTime,
  tdCls,
  thCls,
  trHover,
} from "../ui";

const TONE_CLS: Record<string, string> = {
  ok: "border-emerald-500/35 bg-emerald-500/10 text-emerald-500",
  warn: "border-amber-500/35 bg-amber-500/10 text-amber-500",
  danger: "border-rose-500/35 bg-rose-500/10 text-rose-500",
  muted: "border-[var(--line-strong)] bg-[var(--surface-tint)] text-[var(--muted)]",
};

function ToneBadge({ tone, children }: { tone: string; children: React.ReactNode }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${TONE_CLS[tone] ?? TONE_CLS.muted}`}
    >
      {children}
    </span>
  );
}

const INPUT_CLS = "theme-input-surface ds-input";

/**
 * 真实设备准入（#505）：平台是权威 —— 登记 / 下架 / 删除都会把期望集合重推给 rig。
 * 有在途租约时不能下架或删除；有租约历史的登记项只能下架（审计不可删），页面按错误码给出补救提示。
 */
export function DevicesPage() {
  const { me } = useAuth();
  const [registry, setRegistry] = useState<DeviceRegistry | null>(null);
  const [leases, setLeases] = useState<DeviceLease[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { message, kind, flash, clear } = useOperationFeedback();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [eventsFor, setEventsFor] = useState<string | null>(null);
  const [events, setEvents] = useState<DeviceEvent[]>([]);
  const [form, setForm] = useState({ key: "", transport: "adb", model: "", rig_id: "default" });
  const configuredRigs = useMemo(
    () => (registry?.rig.rigs ?? []).map((rig) => rig.id),
    [registry],
  );

  const canRead = canAccessAnyScope(me, ["tasks:read"]);
  const canManage = deviceCanManage(me);

  const loadSeqRef = useRef(0);
  const loadControllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const seq = ++loadSeqRef.current;
    setError(null);
    try {
      const [nextRegistry, nextLeases] = await Promise.all([
        api.deviceRegistry(controller.signal),
        api.deviceLeases(controller.signal),
      ]);
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      setRegistry(nextRegistry);
      setLeases(nextLeases.leases);
    } catch (cause) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!controller.signal.aborted && seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canRead) void load();
    else setLoading(false);
    return () => {
      loadSeqRef.current += 1;
      loadControllerRef.current?.abort();
    };
  }, [canRead, load]);

  const showPushes = useCallback((result: string, pushes: DeviceRigPush[]) => {
    flash(`${result} · 设备清单推送：${formatRigPushes(pushes)}`, pushes.some((push) => !push.ok) ? "warn" : "ok");
  }, [flash]);

  const runAction = useCallback(
    async (id: string, action: () => Promise<{ rig_pushes: DeviceRigPush[] }>, successNotice: string) => {
      setBusy(id);
      setError(null);
      clear();
      try {
        const result = await action();
        const summary = "released" in result && result.released === 0 ? "当前没有可释放的租约" : successNotice;
        showPushes(summary, result.rig_pushes);
        setConfirmingDelete(null);
        await load();
      } catch (cause) {
        const detail = cause instanceof ApiRequestError
          ? deviceRemedyHint(cause.errorCode) ?? cause.serverMessage
          : cause instanceof Error ? cause.message : null;
        flash(detail || "设备操作结果未知，请刷新列表核对。", "error");
      } finally {
        setBusy(null);
      }
    },
    [clear, flash, load, showPushes],
  );

  const devices = registry?.devices ?? [];
  const activeLeaseCount = useMemo(() => leases.filter((lease) => leaseIsActive(lease.state)).length, [leases]);
  const remedy = deviceRemedyHint(deviceErrorCode(error));

  const submitRegister = async (formEvent: React.FormEvent) => {
    formEvent.preventDefault();
    const key = form.key.trim();
    if (!key) {
      setError("INVALID_BODY: 设备 key（broker 侧设备句柄，通常是序列号）不能为空");
      return;
    }
    setBusy("register");
    setError(null);
    clear();
    try {
      const result = await api.registerDevice({
        key,
        transport: form.transport,
        model: form.model.trim() ? form.model.trim() : null,
        rig_id: form.rig_id,
      });
      showPushes(`已登记 ${key}（rig ${form.rig_id}）`, result.rig_pushes);
      setForm({ key: "", transport: form.transport, model: "", rig_id: form.rig_id });
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const toggleEvents = async (device: DeviceSummary) => {
    if (eventsFor === device.id) {
      setEventsFor(null);
      setEvents([]);
      return;
    }
    setEventsFor(device.id);
    setEvents([]);
    try {
      const payload = await api.deviceEvents(device.id);
      setEvents(payload.events);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  if (!canRead) {
    return (
      <div className="page-scroll">
        <PageHeader title="设备" />
        <EmptyState title="无权访问设备准入" hint="当前主体的 scope 不包含 tasks:read。" />
      </div>
    );
  }

  return (
    <div className="page-scroll">
      <div className="flex flex-col gap-5">
      <PageHeader title="设备" />

      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">设备准入</h3>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`ds-pill ${registry?.rig.enabled ? "is-accent" : ""}`}>
              {registry?.rig.enabled ? "已启用" : "未启用"}
            </span>
            <span className="ds-pill">已登记 {devices.length} 台</span>
            <span className="ds-pill">活跃租约 {activeLeaseCount} 个</span>
          </div>
        </div>
        <div className="ds-surface-body gap-2">
          {registry?.rig.enabled !== false && (
            <p className="text-[13px] text-[var(--text)]">{rigAdmissionSummary(registry?.rig)}</p>
          )}
          {registry?.rig.rigs.map((rig) => (
            <p key={rig.id} className="font-mono text-[12px] text-[var(--muted)]">
              {rig.id} · {rigAdmissionLine(rig)}
            </p>
          ))}
          {registry && registry.rig.invalid_entries.length > 0 ? (
            <div className="ds-inline-warn">
              DEEPSONAR_DEVICE_RIGS 有 {registry.rig.invalid_entries.length} 条无效配置：
              {registry.rig.invalid_entries.join("；")}
            </div>
          ) : null}
          <p className="ds-field-hint">
            支持协议：{registry?.rig.transports.join(" / ") || "—"}
          </p>
        </div>
      </section>

      {canManage ? (
        <section className="ds-surface">
          <div className="ds-surface-head">
            <h3 className="ds-surface-title">登记设备</h3>
          </div>
          <form onSubmit={submitRegister}>
            <div className="ds-surface-body">
              <div className="ds-grid-4">
                <label className="ds-field">
                  <span className="ds-field-label">设备标识</span>
                  <input
                    className={`${INPUT_CLS} ds-input-mono`}
                    value={form.key}
                    onChange={(changeEvent) => setForm({ ...form, key: changeEvent.target.value })}
                    placeholder="例如 EE5TAEYLRK6XQGZP"
                  />
                </label>
                {/* Web 守则：下拉必须用可搜索选择原语（`ci:unit:searchable-selects`），不用原生 select。 */}
                <div className="ds-field">
                  <span className="ds-field-label">传输协议</span>
                  <SearchableSelect
                    value={form.transport}
                    onChange={(value) => setForm({ ...form, transport: value })}
                    options={DEVICE_TRANSPORT_OPTIONS}
                    placeholder="传输协议"
                    ariaLabel="传输协议"
                    clearable={false}
                    className="block w-full [&>button]:min-h-[40px] [&>button]:w-full"
                  />
                </div>
                <label className="ds-field">
                  <span className="ds-field-label">设备型号（可选）</span>
                  <input
                    className={INPUT_CLS}
                    value={form.model}
                    onChange={(changeEvent) => setForm({ ...form, model: changeEvent.target.value })}
                    placeholder="例如 Pixel-7"
                  />
                </label>
                <div className="ds-field">
                  <span className="ds-field-label">目标节点</span>
                  <SearchableSelect
                    value={form.rig_id}
                    onChange={(value) => setForm({ ...form, rig_id: value })}
                    options={deviceRigOptions(configuredRigs)}
                    placeholder="目标节点"
                    ariaLabel="目标节点"
                    clearable={false}
                    className="block w-full [&>button]:min-h-[40px] [&>button]:w-full"
                  />
                </div>
              </div>
            </div>
            <div className="ds-surface-footer justify-end">
              <PrimaryButton type="submit" busy={busy === "register"}>
                登记并同步
              </PrimaryButton>
            </div>
          </form>
        </section>
      ) : (
        <div className="ds-empty-box">
          当前主体没有 <span className="font-mono text-[var(--text)]">admin</span> 权限，仅可查看设备与租约。
        </div>
      )}

      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
      {error ? (
        <div role="alert" className="ds-inline-alert flex-col">
          <p className="m-0 font-mono text-[12px]">{error}</p>
          {remedy ? <p className="m-0">{remedy}</p> : null}
        </div>
      ) : null}

      <section className="flex flex-col gap-3">
        <SectionHeading title="登记项" meta={`${devices.length} 台`} action={<SecondaryButton onClick={() => { clear(); void load(); }}>刷新</SecondaryButton>} />
        {loading ? (
          <p className="text-[13px] text-[var(--muted)]">加载中…</p>
        ) : devices.length === 0 ? (
          <EmptyState
            title="还没有登记设备"
            hint={canManage ? "可在上方登记新设备。" : "当前没有已登记设备。"}
          />
        ) : (
          <DataTable><table className="w-full min-w-[960px]">
            <thead>
              <tr>
                <th className={thCls}>设备标识</th>
                <th className={thCls}>节点</th>
                <th className={thCls}>协议</th>
                <th className={thCls}>型号</th>
                <th className={thCls}>状态</th>
                <th className={thCls}>在途租约</th>
                <th className={thCls}>更新时间</th>
                <th className={thCls}>操作</th>
              </tr>
            </thead>
            <tbody>
              {devices.map((device) => (
                <tr key={device.id} className={trHover}>
                  <td className={tdCls}>
                    <span className="font-mono text-[12px] text-[var(--text)]">{device.key}</span>
                    <p className="font-mono text-[11px] text-[var(--muted)]">{device.project_id ?? "平台共享池"}</p>
                  </td>
                  <td className={tdCls}>
                    <span className="font-mono text-[12px] text-[var(--text)]">{device.rig_id}</span>
                  </td>
                  <td className={tdCls}>{device.transport}</td>
                  <td className={tdCls}>{device.model ?? "—"}</td>
                  <td className={tdCls}>
                    <ToneBadge tone={deviceStatusTone(device.status)}>{deviceStatusLabel(device.status)}</ToneBadge>
                    <p className="mt-1 text-[11px] text-[var(--muted)]">{deviceAdmissionLabel(device, registry?.rig)}</p>
                  </td>
                  <td className={tdCls}>
                    {device.lease_id ? (
                      <span className="font-mono text-[11px] text-[var(--badge-warn)]">
                        {leaseStateLabel(device.lease_state)} · {device.lease_job_id?.slice(0, 8)}
                      </span>
                    ) : (
                      <span className="text-[var(--muted)]">—</span>
                    )}
                  </td>
                  <td className={tdCls}>{formatTime(device.updated_at)}</td>
                  <td className={tdCls}>
                    <div className="flex flex-wrap items-center gap-2">
                      <SecondaryButton onClick={() => void toggleEvents(device)}>
                        {eventsFor === device.id ? "收起事件" : "事件"}
                      </SecondaryButton>
                      {canManage ? (
                        <>
                          {device.status === "revoked" || device.status === "maintenance" ? (
                            <SecondaryButton
                              disabled={busy === device.id}
                              onClick={() =>
                                void runAction(device.id, () => api.setDeviceStatus(device.id, "enable"), `已启用 ${device.key}`)
                              }
                            >
                              启用
                            </SecondaryButton>
                          ) : (
                            <SecondaryButton
                              disabled={busy === device.id}
                              onClick={() =>
                                void runAction(
                                  device.id,
                                  () => api.setDeviceStatus(device.id, "maintenance"),
                                  `已把 ${device.key} 转为维护（不再下发给 rig）`,
                                )
                              }
                            >
                              转维护
                            </SecondaryButton>
                          )}
                          <SecondaryButton
                            disabled={busy === device.id}
                            onClick={() =>
                              void runAction(device.id, () => api.setDeviceStatus(device.id, "revoke"), `已下架 ${device.key}`)
                            }
                          >
                            下架
                          </SecondaryButton>
                          {confirmingDelete === device.id ? (
                            <PrimaryButton
                              busy={busy === device.id}
                              onClick={() =>
                                void runAction(device.id, () => api.deleteDevice(device.id), `已删除登记项 ${device.key}`)
                              }
                            >
                              确认删除
                            </PrimaryButton>
                          ) : (
                            <SecondaryButton disabled={busy === device.id} onClick={() => setConfirmingDelete(device.id)}>
                              删除
                            </SecondaryButton>
                          )}
                        </>
                      ) : null}
                    </div>
                    {eventsFor === device.id ? (
                      <div className="mt-2 flex flex-col gap-1 rounded-lg border border-[var(--line)] bg-[var(--bg)] p-2.5">
                        {events.length === 0 ? (
                          <p className="text-[12px] text-[var(--muted)]">没有事件。</p>
                        ) : (
                          events.map((deviceEvent) => (
                            <p key={deviceEvent.id} className="font-mono text-[11px] text-[var(--muted)]">
                              {formatTime(deviceEvent.created_at)} · {deviceEvent.action} · {deviceEvent.actor}
                            </p>
                          ))
                        )}
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></DataTable>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <SectionHeading title="设备租约" meta={`${leases.length} 条（在途 ${activeLeaseCount}）`} />
        {leases.length === 0 ? (
          <EmptyState title="暂无设备租约" hint="任务使用真机时会在此显示租约记录。" />
        ) : (
          <DataTable><table className="w-full min-w-[720px]">
            <thead>
              <tr>
                <th className={thCls}>设备</th>
                <th className={thCls}>状态</th>
                <th className={thCls}>任务 Job</th>
                <th className={thCls}>到期</th>
                <th className={thCls}>释放原因</th>
                <th className={thCls}>操作</th>
              </tr>
            </thead>
            <tbody>
              {leases.map((lease) => (
                <tr key={lease.id} className={trHover}>
                  <td className={tdCls}>
                    <span className="font-mono text-[12px] text-[var(--text)]">{lease.device_key}</span>
                    <p className="font-mono text-[11px] text-[var(--muted)]">{lease.device_transport}</p>
                  </td>
                  <td className={tdCls}>
                    <ToneBadge tone={leaseIsActive(lease.state) ? "warn" : "muted"}>{leaseStateLabel(lease.state)}</ToneBadge>
                  </td>
                  <td className={tdCls}>
                    <span className="font-mono text-[11px] text-[var(--muted)]">{lease.job_id.slice(0, 8)}</span>
                  </td>
                  <td className={tdCls}>{lease.expires_at ? formatTime(lease.expires_at) : "—"}</td>
                  <td className={tdCls}>{lease.release_reason ?? "—"}</td>
                  <td className={tdCls}>
                    {canManage && leaseIsActive(lease.state) ? (
                      <SecondaryButton
                        disabled={busy === lease.id}
                        onClick={() =>
                          void runAction(
                            lease.id,
                            () => api.releaseDeviceLease(lease.id),
                            `已强制释放 ${lease.device_key} 的租约`,
                          )
                        }
                      >
                        强制释放
                      </SecondaryButton>
                    ) : (
                      <span className="text-[var(--muted)]">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></DataTable>
        )}
      </section>

      </div>
    </div>
  );
}

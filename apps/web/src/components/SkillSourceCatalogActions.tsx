import { useEffect, useRef, useState } from "react";
import { Trash } from "@phosphor-icons/react";
import { api, type SkillSource, type SkillSourceAutoUpdateMode, type SkillTrustStatus } from "../api";
import { useAuth } from "../auth";
import { canAccessAnyScope } from "../permissions";
import { formatSkillSourceSyncFlash } from "../skill-source-sync-flash";
import { useConfirmDialog } from "./ConfirmDialog";
import { useOperationFeedback } from "../use-operation-feedback";
import { FeedbackNotice } from "../FeedbackNotice";

const actionClass =
  "inline-flex h-7 items-center gap-1 rounded-md border border-[var(--line-strong)] bg-[var(--panel)] px-2.5 text-[12px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45";

const dangerActionClass =
  "inline-flex h-7 items-center gap-1 rounded-md border border-[var(--toast-error-border)] bg-[var(--panel)] px-2.5 text-[12px] font-medium text-[var(--toast-error-fg)] transition-colors hover:bg-[var(--toast-error-bg)] disabled:cursor-not-allowed disabled:opacity-45";

const OFFICIAL_SKILLS_CANONICAL_URL_RE = /^https:\/\/github\.com(?::443)?\/summersec\/deepsonar-skills(?:\.git)?\/*$/iu;

type CatalogSource = Pick<
  SkillSource,
  | "id"
  | "name"
  | "trust_status"
  | "enabled"
  | "auto_update"
  | "effective_auto_update"
  | "source_instance_id"
  | "revocation_epoch"
  | "candidate_hash"
  | "candidate_json"
  | "official"
  | "official_catalog_version"
  | "last_checked_at"
  | "last_sync_error"
> & Partial<Pick<SkillSource, "repo_url" | "branch">>;

export interface SkillSourceCatalogActionsProps {
  source: CatalogSource;
  disabled?: boolean;
  onChanged: () => Promise<void> | void;
  onDelete?: () => Promise<void> | void;
  scopeKey?: string;
}

export function SkillSourceCatalogActions({
  source,
  disabled = false,
  onChanged,
  onDelete,
  scopeKey,
}: SkillSourceCatalogActionsProps) {
  const { me } = useAuth();
  const confirm = useConfirmDialog();
  const canManage = canAccessAnyScope(me, ["skills:write"]) && !me?.actor?.project_id;
  // A new object is a generation, not just a value: A → B → A must fence A's late work.
  const key = JSON.stringify([
    scopeKey,
    source.id,
    source.name,
    source.trust_status,
    source.enabled,
    source.auto_update,
    source.effective_auto_update,
    source.source_instance_id,
    source.revocation_epoch,
    source.candidate_hash,
    source.candidate_json,
    canManage,
  ]);
  const fence = useRef({ key, mounted: true });
  if (fence.current.key !== key) fence.current = { key, mounted: true };
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;
  const deleteRef = useRef(onDelete);
  deleteRef.current = onDelete;
  const [busy, setBusy] = useState<object | null>(null);
  const inFlight = useRef<object | null>(null);
  const feedbackScope = JSON.stringify([scopeKey, source.id, source.source_instance_id, canManage]);
  const { message, kind, flash, clear } = useOperationFeedback(feedbackScope);
  useEffect(() => {
    fence.current.mounted = true;
    return () => { fence.current.mounted = false; };
  }, []);
  const token = fence.current;
  const current = () => token === fence.current && token.mounted;
  const nonceReady = Boolean(
    source.source_instance_id?.trim()
    && source.revocation_epoch?.trim()
    && source.trust_status
    && typeof source.enabled === "boolean",
  );
  const candidate = source.candidate_json;
  const candidateReady = Boolean(
    source.candidate_hash?.trim()
    && candidate
    && candidate.schema === "deepsonar.skill-source-candidate/v1"
    && candidate.source_instance_id === source.source_instance_id
    && candidate.revocation_epoch === source.revocation_epoch,
  );
  const blocked = disabled || busy === token || !nonceReady;

  const isOfficialSkillsRepo = Boolean(
    source.repo_url
    && source.branch
    && source.branch.trim().replace(/^refs\/heads\//, "") === "main"
    && OFFICIAL_SKILLS_CANONICAL_URL_RE.test(source.repo_url.trim()),
  );
  const effectiveAutoUpdate =
    source.effective_auto_update
    ?? (source.enabled === true
      && source.trust_status === "trusted"
      && (source.auto_update === "on"
        || (source.auto_update !== "off" && (source.official === true || isOfficialSkillsRepo))));
  const showApproveButton =
    !source.official
    && !(source.trust_status === "trusted" && source.enabled && effectiveAutoUpdate && !candidateReady);

  async function toggleAutoUpdate() {
    if (!canManage || blocked || inFlight.current === token || source.trust_status !== "trusted" || !source.enabled) return;
    const nextMode: SkillSourceAutoUpdateMode = effectiveAutoUpdate ? "off" : "on";
    const id = source.id;
    const opts = { expected_epoch: source.revocation_epoch!, expected_instance_id: source.source_instance_id! };
    const refresh = () => changedRef.current();
    inFlight.current = token;
    setBusy(token);
    clear();
    try {
      const updated = await api.setSkillSourceAutoUpdate(id, nextMode, opts);
      if (!current()) return;
      const msg = nextMode === "on"
        ? (updated.sync_error
          ? `已开启自动更新，但立即同步失败（${updated.sync_error}），将在下轮刷新重试`
          : updated.sync_result?.auto_published
            ? `已开启自动更新并发布最新目录（${updated.sync_result.modules} 个模块）`
            : "已开启自动更新，目录已是最新")
        : "已关闭自动更新（改为手动同步与审批）";
      flash(msg, updated.sync_error ? "warn" : "ok");
      try { await refresh(); } catch { /* best-effort metadata refresh */ }
    } catch (error) {
      if (!current()) return;
      flash(`切换自动更新失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      if (inFlight.current === token) inFlight.current = null;
      if (current()) setBusy(null);
    }
  }

  async function runDelete() {
    if (!canManage || blocked || inFlight.current === token || !deleteRef.current) return;
    const confirmed = await confirm({
      title: "删除平台模块源",
      description: source.official
        ? `删除「${source.name}」会移除内置离线目录配置；后续新 Job 将无法发现其中的官方编排与摘要 Skill，不影响已创建 Job 的历史快照。`
        : `删除「${source.name}」会从平台移除该模块源及项目关联；后续新 Job 无法拉取该源 Skill，不影响已创建 Job 的历史快照。`,
      confirmLabel: "确认删除",
      tone: "danger",
    });
    if (!confirmed || !current()) return;
    inFlight.current = token;
    setBusy(token);
    clear();
    try {
      await deleteRef.current();
    } catch (error) {
      if (current()) flash(`删除失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      if (inFlight.current === token) inFlight.current = null;
      if (current()) setBusy(null);
    }
  }

  async function run(action: "sync" | SkillTrustStatus) {
    if (!canManage || blocked || inFlight.current === token) return;
    if (action === "trusted" && !source.official && (!candidateReady || source.trust_status === "disabled")) return;
    if (action === "sync" && source.trust_status === "disabled") return;
    // Capture every approval precondition before the confirmation await.
    const id = source.id;
    const options = {
      expected_epoch: source.revocation_epoch!,
      expected_instance_id: source.source_instance_id!,
      enabled: action === "trusted",
      ...(action === "trusted" && !source.official ? { candidate_hash: source.candidate_hash! } : {}),
    };
    const refresh = () => changedRef.current();
    inFlight.current = token;
    setBusy(token);
    clear();
    try {
      let description = action === "trusted"
        ? `批准「${source.name}」候选 ${source.candidate_hash}（commit ${candidate?.commit_sha ?? "未知"}，${candidate?.module_count} 个模块）。这是平台全局操作：trusted + enabled 后，所有未显式停用此源的项目后续 Job 默认可用，无需各项目勾选。发布会更新当前目录并清理失效 RoleConfig 引用，不改已创建 Job 快照。`
        : `这是平台全局操作，不是单项目操作。${action === "quarantined" ? "移至隔离" : "禁用"}会沿撤销 epoch 阻止后续 pull；重新启用须先隔离、同步新候选再审批，不能恢复旧 live 授权。`;
      if (source.official) {
        description = action === "trusted"
          ? "恢复官方目录对后续 Job 的授权。已停用该源的项目保持停用。"
          : "撤销官方目录的平台授权。自动检查保留此设置。";
      }
      if (
        action !== "sync"
        && !(await confirm({
          title: action === "trusted" ? "批准并启用平台源" : "撤销平台源授权",
          description,
          confirmLabel: action === "trusted" ? "确认批准并启用" : "确认撤销",
          tone: action === "trusted" ? "default" : "danger",
        }))
      ) {
        return;
      }
      if (!current()) return;
      let result: string;
      try {
        if (action === "sync") {
          const synced = await api.syncSkillSource(id);
          result = source.official ? "官方目录检查完成" : formatSkillSourceSyncFlash(synced);
        } else {
          await api.trustSkillSource(id, action, options);
          if (source.official) result = action === "trusted" ? "已启用官方源" : "已撤销官方源授权";
          else if (action === "trusted") result = "已批准并启用平台源";
          else result = action === "quarantined" ? "已移至隔离；请同步新候选后审批" : "已禁用平台源";
        }
      } catch (error) {
        if (!current()) return;
        const failure = `${action === "sync" ? "同步" : "操作"}失败：${error instanceof Error ? error.message : String(error)}`;
        flash(failure, "error");
        try { if (current()) await refresh(); } catch { /* Keep the write error; metadata refresh is best effort. */ }
        return;
      }
      if (!current()) return;
      flash(result, "ok");
      try {
        await refresh();
      } catch (error) {
        if (current()) flash(`${result}；刷新失败，请重新加载元数据：${error instanceof Error ? error.message : String(error)}`, "warn");
      }
    } finally {
      if (inFlight.current === token) inFlight.current = null;
      if (current()) setBusy(null);
    }
  }

  return (
    <div className="flex w-full flex-col gap-2 text-[12px]">
      {source.official && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[var(--muted)]">
          <span className="font-mono">
            {source.official_catalog_version ? `随包目录 v${source.official_catalog_version}` : "暂无随包目录"}
          </span>
          {source.last_checked_at && (
            <span className="font-mono text-[11px]">· 最近检查 {new Date(source.last_checked_at).toLocaleString()}</span>
          )}
          {source.last_sync_error && (
            <span className="rounded border border-[var(--toast-warn-border)] bg-[var(--toast-warn-bg)] px-1.5 py-0.5 text-[11px] text-[var(--toast-warn-fg)]">
              {source.official_catalog_version && source.enabled
                ? `在线检查未连通，继续使用随包目录 v${source.official_catalog_version}`
                : "目录检查失败"}
              （<span className="font-mono">{source.last_sync_error}</span>）
            </span>
          )}
        </div>
      )}

      {!source.official && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[var(--muted)]">
          {source.candidate_hash ? (
            <span className="break-all rounded border border-[var(--toast-warn-border)] bg-[var(--toast-warn-bg)] px-2 py-0.5 font-mono text-[11px] text-[var(--toast-warn-fg)]">
              待批候选 {source.candidate_hash}
              {candidate && ` · commit ${candidate.commit_sha ?? "未知"} · ${candidate.module_count} 模块 · ${candidate.synced_at}`}
            </span>
          ) : (
            <span className="font-mono text-[11px]">
              {source.candidate_hash === undefined
                ? "候选状态未知，请刷新元数据"
                : effectiveAutoUpdate
                  ? "无待批候选（已开启自动更新）"
                  : "无待批候选（不代表 live 已健康核验）"}
            </span>
          )}
          <details className="inline-block text-[11px] text-[var(--muted)]">
            <summary className="cursor-pointer select-none hover:text-[var(--text)]">技术详情</summary>
            <div className="mt-1 break-all font-mono text-[11px] text-[var(--muted)]">
              {`instance ${source.source_instance_id ?? "未知"} · epoch ${source.revocation_epoch ?? "未知"}`}
            </div>
          </details>
        </div>
      )}

      {!canManage && source.trust_status === "trusted" && source.enabled && (
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
              effectiveAutoUpdate
                ? "border-[var(--toast-ok-border)] bg-[var(--toast-ok-bg)] text-[var(--toast-ok-fg)]"
                : "border-[var(--line-strong)] bg-[var(--surface-control)] text-[var(--muted)]"
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${effectiveAutoUpdate ? "bg-[var(--live)]" : "bg-[var(--muted)]"}`}
            />
            {effectiveAutoUpdate ? "自动更新：已开启" : "自动更新：已关闭"}
          </span>
        </div>
      )}

      {canManage && !source.official && source.trust_status === "disabled" && (
        <p className="text-[var(--toast-warn-fg)]">先移至隔离，再同步新候选并审批；不能恢复旧 live 授权。</p>
      )}

      {canManage && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {!source.official && (
              <button
                type="button"
                className={actionClass}
                disabled={blocked || source.trust_status === "disabled"}
                onClick={() => void run("sync")}
              >
                {effectiveAutoUpdate ? "立即同步" : "同步候选"}
              </button>
            )}
            {showApproveButton && (
              <button
                type="button"
                className={actionClass}
                disabled={blocked || !candidateReady || source.trust_status === "disabled"}
                onClick={() => void run("trusted")}
              >
                批准并启用
              </button>
            )}
            {source.official && !source.enabled && (
              <button type="button" className={actionClass} disabled={blocked} onClick={() => void run("trusted")}>
                启用官方源
              </button>
            )}
            {source.trust_status === "trusted" && source.enabled && (
              <button
                type="button"
                role="switch"
                aria-checked={effectiveAutoUpdate}
                aria-label={`${source.name} 自动更新`}
                title={
                  effectiveAutoUpdate
                    ? "当前已开启自动更新；点击关闭（改为手动同步与审批）"
                    : "当前已关闭自动更新；点击开启（同步校验后自动发布）"
                }
                disabled={blocked}
                onClick={() => void toggleAutoUpdate()}
                className={`inline-flex h-7 items-center gap-2 rounded-full border px-2.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  effectiveAutoUpdate
                    ? "border-[var(--toast-ok-border)] bg-[var(--toast-ok-bg)] text-[var(--toast-ok-fg)] hover:brightness-95"
                    : "border-[var(--line-strong)] bg-[var(--surface-control)] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                }`}
              >
                <span>自动更新</span>
                <span
                  aria-hidden="true"
                  className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors motion-reduce:transition-none ${
                    effectiveAutoUpdate ? "bg-[var(--live)]" : "bg-[var(--line-strong)]"
                  }`}
                >
                  <span
                    className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none ${
                      effectiveAutoUpdate ? "translate-x-3" : "translate-x-0"
                    }`}
                  />
                </span>
                <span className="font-mono text-[11px]">{effectiveAutoUpdate ? "已开启" : "已关闭"}</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
            {source.trust_status !== "quarantined" && (
              <button type="button" className={actionClass} disabled={blocked} onClick={() => void run("quarantined")}>
                移至隔离
              </button>
            )}
            {source.trust_status !== "disabled" && (
              <button type="button" className={dangerActionClass} disabled={blocked} onClick={() => void run("disabled")}>
                禁用
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                title="删除平台源"
                aria-label={`删除 ${source.name}`}
                disabled={blocked}
                onClick={() => void runDelete()}
                className={dangerActionClass}
              >
                <Trash size={12} />
                <span>删除</span>
              </button>
            )}
          </div>
        </div>
      )}

      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
    </div>
  );
}

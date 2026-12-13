import { FloppyDisk } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { api, type EffectiveRules, type ProjectSettings } from "../api";
import {
  formatStoredProjectJobQuota,
  nextProjectJobQuotaOnReload,
  parseProjectJobQuotaDraft,
} from "../project-job-quota-draft";
import { HelpTip } from "../ui";

/**
 * 项目调度配额独立保存（#644）：草稿与服务端基线分离，其他设置刷新不覆盖未保存输入。
 */
export function ProjectJobQuotaSection({
  projectId,
  settings,
  rules,
  storedQuota,
  onFlash,
  onSettingsSaved,
}: {
  projectId: string;
  settings: ProjectSettings;
  rules: EffectiveRules;
  /** 服务端 rules.maxConcurrentJobs；父级 settings reload 时传入 */
  storedQuota: unknown;
  onFlash: (message: string, kind: "ok" | "error") => void;
  onSettingsSaved: (saved: ProjectSettings) => void;
}) {
  const [draft, setDraft] = useState("");
  const [baseline, setBaseline] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);
  const draftRef = useRef(draft);
  const baselineRef = useRef(baseline);
  draftRef.current = draft;
  baselineRef.current = baseline;

  useEffect(() => {
    draftRef.current = "";
    baselineRef.current = "";
    setDraft("");
    setBaseline("");
    setSaved(false);
    setFailed(false);
  }, [projectId]);

  useEffect(() => {
    const next = nextProjectJobQuotaOnReload(draftRef.current, baselineRef.current, storedQuota);
    setDraft(next.draft);
    setBaseline(next.baseline);
  }, [storedQuota, projectId]);

  let draftError: string | null = null;
  try { parseProjectJobQuotaDraft(draft); }
  catch (error) { draftError = error instanceof Error ? error.message : String(error); }

  const save = async () => {
    let maxConcurrentJobs: number | null;
    try {
      maxConcurrentJobs = parseProjectJobQuotaDraft(draft);
    } catch (e) {
      setFailed(true);
      onFlash(`保存失败：${e instanceof Error ? e.message : e}`, "error");
      return;
    }
    setBusy(true);
    setSaved(false);
    setFailed(false);
    try {
      const result = await api.patchSettings(projectId, { rules: { maxConcurrentJobs } });
      if ("saved" in result && result.saved === false) {
        setFailed(true);
        onFlash("保存失败：运行镜像准备中，请稍后重试", "error");
        return;
      }
      const snapshot = result as ProjectSettings;
      onSettingsSaved(snapshot);
      const nextBaseline = formatStoredProjectJobQuota(
        (snapshot.rules as { maxConcurrentJobs?: unknown } | undefined)?.maxConcurrentJobs,
      );
      setDraft(nextBaseline);
      setBaseline(nextBaseline);
      onFlash("项目调度配额已保存（下一 Job claim 生效）", "ok");
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setFailed(true);
      onFlash(`保存失败：${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ds-surface">
      <div className="ds-surface-head">
        <h3 className="ds-surface-title">
          项目调度配额
          <HelpTip>
            该项目所有任务共享此额度，留空继承全局，0 暂停领取新 Job。有效上限取项目设置与全局上限的较小值，不影响已运行 Job。
          </HelpTip>
        </h3>
        <span className="ds-pill">
          当前运行 / 有效上限：{settings.active_jobs} / {rules.maxConcurrentJobs ?? "不限"}
        </span>
      </div>
      <div className="ds-surface-body">
        <div className="ds-grid-2">
          <div className="ds-field">
            <label htmlFor={`project-quota-${projectId}`} className="ds-field-label">
              最大同时运行 Job 数
              <HelpTip>留空继承全局 {rules.maxJobsPerProject ?? "不限"}；0 暂停领取。</HelpTip>
            </label>
            <input
              id={`project-quota-${projectId}`}
              type="number"
              min={0}
              max={rules.maxJobsPerProject ?? 1000}
              step={1}
              disabled={busy}
              aria-invalid={Boolean(draftError)}
              aria-describedby={draftError ? `project-quota-error-${projectId}` : undefined}
              placeholder={`继承全局 ${rules.maxJobsPerProject ?? "不限"}`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="theme-input-surface ds-input ds-input-mono"
            />
            {draftError && <p id={`project-quota-error-${projectId}`} role="alert" className="ds-field-error">{draftError}</p>}
          </div>
          <div className="ds-field justify-center">
            <span className="ds-field-meta">
              来源：{rules.maxConcurrentJobsSource === "project" ? "项目设置" : "继承全局"} · 全局硬上限 {rules.maxJobsPerProject ?? "不限"}
            </span>
            {rules.maxConcurrentJobsSource === "project" && rules.maxConcurrentJobs !== null && (rules.maxJobsPerProject === null || rules.maxConcurrentJobs < rules.maxJobsPerProject) && (
              <p className="ds-field-hint">已被项目设置收紧（未达到全局硬上限）</p>
            )}
            {rules.maxConcurrentJobsSource === "project" && typeof storedQuota === "number" && rules.maxJobsPerProject !== null && storedQuota > rules.maxJobsPerProject && (
              <p className="ds-field-warn">项目设置超过全局硬上限，当前按全局硬上限运行</p>
            )}
          </div>
        </div>
      </div>
      <div className="ds-surface-footer">
        <span className="ds-surface-meta">独立保存 · 下一 Job 生效</span>
        <button
          type="button"
          onClick={() => void save()}
          disabled={busy || draft === baseline || Boolean(draftError)}
          className="ds-primary-btn bg-acc-500"
        >
          <FloppyDisk size={14} /> {busy ? "保存中…" : saved ? "已保存" : failed ? "保存失败" : "保存项目配额"}
        </button>
      </div>
    </section>
  );
}

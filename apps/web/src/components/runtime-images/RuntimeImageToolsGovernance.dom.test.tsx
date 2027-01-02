import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type {
  RuntimeImageToolRequestsResponse,
  RuntimeImageToolsObservabilityResponse,
  SupportToolRequestResponse,
} from "@deepsonar/shared-types";
import { ApiResponseFormatError } from "../../api-response-guard";
import { RuntimeImageToolsHttpError, supportRuntimeImageToolRequest } from "./runtime-image-tools-api";
import { RuntimeImageToolsObservabilityPanel } from "./RuntimeImageToolsObservabilityPanel";
import { RuntimeImageToolRequestsPanel } from "./RuntimeImageToolRequestsPanel";

async function mount(node: ReturnType<typeof createElement>) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1/images",
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
    await Promise.resolve();
    await Promise.resolve();
  });

  return {
    container,
    document: dom.window.document,
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true, writable: true });
      Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true, writable: true });
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    },
  };
}

const OBS_FIXTURE: RuntimeImageToolsObservabilityResponse = {
  scope: "global",
  project_id: null,
  generated_at: "2026-12-28T12:00:00.000Z",
  summary: {
    version_count: 1,
    tool_entry_count: 3,
    observed_used_count: 1,
    no_direct_usage_observed_count: 0,
    partial_no_usage_observed_count: 0,
    uncollected_count: 1,
    no_runs_count: 1,
    total_jobs: 2,
    observed_jobs: 1,
    coverage_ratio: 0.5,
  },
  versions: [
    {
      runtime_image_id: "00000000-0000-4000-8000-000000000001",
      image_key: "deepsonar-base",
      image_name: "DeepSonar Base",
      official: true,
      runtime_image_version_id: "00000000-0000-4000-8000-000000000002",
      version: "1.0.0",
      is_current_latest_trusted: true,
      trust_status: "trusted",
      tools_manifest_sha256: null,
      tool_count: 3,
      total_jobs: 2,
      observed_jobs: 1,
      uncollected_jobs: 1,
      coverage_ratio: 0.5,
    },
  ],
  items: [
    {
      runtime_image_id: "00000000-0000-4000-8000-000000000001",
      image_key: "deepsonar-base",
      image_name: "DeepSonar Base",
      official: true,
      runtime_image_version_id: "00000000-0000-4000-8000-000000000002",
      version: "1.0.0",
      is_current_latest_trusted: true,
      trust_status: "trusted",
      tools_manifest_sha256: null,
      tool_name: "jq",
      tool_version: "1.7",
      source: "apt",
      capabilities: ["json"],
      observation_status: "observed_used",
      invocation_count: 7,
      used_jobs: 1,
      used_projects: 1,
      total_jobs_on_version: 2,
      observed_jobs_on_version: 1,
      uncollected_jobs_on_version: 1,
      last_observed_at: "2026-12-28T11:55:00.000Z",
    },
    {
      runtime_image_id: "00000000-0000-4000-8000-000000000001",
      image_key: "deepsonar-base",
      image_name: "DeepSonar Base",
      official: true,
      runtime_image_version_id: "00000000-0000-4000-8000-000000000002",
      version: "1.0.0",
      is_current_latest_trusted: true,
      trust_status: "trusted",
      tools_manifest_sha256: null,
      tool_name: "nmap",
      tool_version: "7.94",
      source: "apt",
      capabilities: ["network"],
      observation_status: "uncollected",
      invocation_count: null,
      used_jobs: null,
      used_projects: null,
      total_jobs_on_version: 2,
      observed_jobs_on_version: 0,
      uncollected_jobs_on_version: 2,
      last_observed_at: null,
    },
  ],
  data_notes: ["「未采集」与「无运行」的统计值返回空（—），与「未见直接调用」的 0 次区分。"],
};

const REQ_FIXTURE: RuntimeImageToolRequestsResponse = {
  scope: "global",
  project_id: null,
  generated_at: "2026-12-28T12:00:00.000Z",
  summary: {
    total_count: 1,
    open_count: 1,
    under_review_count: 0,
    planned_count: 0,
    implemented_count: 0,
    rejected_count: 0,
  },
  items: [
    {
      id: "00000000-0000-4000-8000-000000000099",
      target_image_key: "deepsonar-base",
      target_image_name: "DeepSonar Base",
      tool_name: "python-docx",
      normalized_tool_key: "python-docx",
      tool_kind: "python_package",
      suggested_source: "pip",
      status: "open",
      decision_reason: null,
      resolved_in_version: null,
      merged_into_id: null,
      merged_children_count: 0,
      reviewed_by: null,
      reviewed_at: null,
      created_by_kind: "agent",
      created_at: "2026-12-28T10:00:00.000Z",
      updated_at: "2026-12-28T11:00:00.000Z",
      support_job_count: 3,
      support_project_count: 2,
      human_support_count: 1,
      total_support_count: 4,
      current_actor_supported: false,
      recent_reasons: [
        {
          voter_kind: "agent",
          project_id: "00000000-0000-4000-8000-000000000010",
          job_id: "00000000-0000-4000-8000-000000000020",
          actor_id: null,
          reason: "需要解析 docx 报告证据",
          suggested_source: "pip",
          created_at: "2026-12-28T10:30:00.000Z",
        },
      ],
      reasons_truncated: false,
    },
  ],
  data_notes: ["同镜像同名需求自动归并；Agent 按任务去重，维护者按账号去重。"],
};

test("observability panel renders 5-state metrics with dashes instead of zero for uncollected tools", async () => {
  const mounted = await mount(
    createElement(RuntimeImageToolsObservabilityPanel, {
      fetcher: async () => OBS_FIXTURE,
    }),
  );
  try {
    const text = mounted.container.textContent ?? "";
    assert.match(text, /已观测使用/);
    assert.match(text, /未采集/);
    assert.match(text, /当前最新可信/);
    assert.equal(text.includes("不使用 0 代替未知"), false);
    assert.equal(text.includes("尚缺采集证据"), false);
    assert.equal(text.includes("统计值显示为 —"), false);
    const notesDetails = mounted.container.querySelector("details");
    assert.ok(notesDetails);
    assert.equal(notesDetails.open, false);
    assert.match(notesDetails.querySelector("summary")?.textContent ?? "", /统计口径/);
    const rows = [...mounted.container.querySelectorAll("tbody tr")];
    assert.equal(rows.length, 2);
    assert.match(rows[0]!.textContent ?? "", /jq/);
    assert.match(rows[0]!.textContent ?? "", /7/);
    const nmapCells = [...rows[1]!.querySelectorAll("td")].map((td) => td.textContent?.trim());
    assert.equal(nmapCells[3], "—");
    assert.equal(nmapCells[4], "—");
    assert.equal(nmapCells[5], "—");
  } finally {
    await mounted.unmount();
  }
});

test("observability panel distinguishes 403 and 503 without filling zero", async () => {
  const forbidden = await mount(
    createElement(RuntimeImageToolsObservabilityPanel, {
      fetcher: async () => {
        throw new RuntimeImageToolsHttpError(403, "scope missing", "AUTH_SCOPE_REQUIRED");
      },
    }),
  );
  try {
    const text = forbidden.container.textContent ?? "";
    assert.match(text, /无权查看镜像工具观测/);
    assert.equal(forbidden.container.querySelector("table"), null);
  } finally {
    await forbidden.unmount();
  }

  const unavailable = await mount(
    createElement(RuntimeImageToolsObservabilityPanel, {
      fetcher: async () => {
        throw new RuntimeImageToolsHttpError(503, "db offline", "SERVICE_UNAVAILABLE");
      },
    }),
  );
  try {
    const text = unavailable.container.textContent ?? "";
    assert.match(text, /HTTP 503/);
    assert.match(text, /重试/);
    assert.equal(text.includes("不会将失败结果显示为 0"), false);
    assert.equal(unavailable.container.querySelector("table"), null);
  } finally {
    await unavailable.unmount();
  }
});

test("requests panel shows independent support counts, expands reasons, and guards review disclaimer", async () => {
  const mounted = await mount(
    createElement(RuntimeImageToolRequestsPanel, {
      canManage: true,
      canApprove: true,
      fetcher: async () => REQ_FIXTURE,
    }),
  );
  try {
    const text = mounted.container.textContent ?? "";
    assert.match(text, /python-docx/);
    assert.match(text, /任务认同/);
    assert.match(text, /项目认同/);
    assert.match(text, /人工认同/);
    assert.equal(text.includes("不会自动安装、删除或修改任何镜像"), false);
    assert.equal(text.includes("仅记录审议决定"), false);
    const notesDetails = mounted.container.querySelector("details");
    assert.ok(notesDetails);
    assert.equal(notesDetails.open, false);
    assert.match(notesDetails.querySelector("summary")?.textContent ?? "", /治理口径/);

    const expandBtn = [...mounted.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("查看理由"),
    );
    assert.ok(expandBtn);
    await act(async () => {
      expandBtn.click();
    });
    assert.match(mounted.container.textContent ?? "", /需要解析 docx 报告证据/);

    const reviewBtn = [...mounted.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("人工审议"),
    );
    assert.ok(reviewBtn);
    await act(async () => {
      reviewBtn.click();
    });
    assert.match(mounted.container.textContent ?? "", /仅记录审议决定/);
    assert.match(mounted.container.textContent ?? "", /审议状态/);
  } finally {
    await mounted.unmount();
  }
});

for (const [action, count, notice] of [
  ["supported", 2, "已认同「python-docx」（当前人工认同 2）。"],
  ["already_supported", 1, "你已认同过「python-docx」，未重复计数。"],
] as const) {
  test(`#2090 ${action}：${notice}`, async (t) => {
    const item = REQ_FIXTURE.items[0]!;
    const response = {
      action, request_id: item.id, support_job_count: item.support_job_count,
      support_project_count: item.support_project_count, human_support_count: count,
    } satisfies SupportToolRequestResponse;
    const post = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, `/api/runtime-images/tool-requests/${item.id}/support`);
      assert.equal(init.method, "POST");
      return Response.json(response);
    });
    const mounted = await mount(createElement(RuntimeImageToolRequestsPanel, {
      canManage: true,
      canApprove: false,
      fetcher: async () => post.mock.callCount() === 0 ? REQ_FIXTURE : {
        ...REQ_FIXTURE,
        items: [{ ...item, human_support_count: count, total_support_count: item.support_job_count + count, current_actor_supported: true }],
      },
    }));
    try {
      const button = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent?.includes("+1 认同"));
      assert.ok(button);
      assert.match(mounted.container.textContent ?? "", /人工认同1/);
      await act(async () => { button.click(); });
      assert.equal(post.mock.callCount(), 1);
      assert.ok(mounted.container.textContent?.includes(notice));
      assert.ok(mounted.container.textContent?.includes(`人工认同${count}`));
      assert.equal(mounted.container.querySelector("article button:disabled span")?.textContent, "已认同");
    } finally {
      await mounted.unmount();
    }
  });
}

test("#2090 响应缺少认同结果时拒绝报成功", async (t) => {
  const id = REQ_FIXTURE.items[0]!.id;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    request_id: id, support_job_count: 3, support_project_count: 2, human_support_count: 1,
  }));
  await assert.rejects(supportRuntimeImageToolRequest(id), ApiResponseFormatError);
  const mounted = await mount(createElement(RuntimeImageToolRequestsPanel, {
    canManage: true, canApprove: false, fetcher: async () => REQ_FIXTURE,
  }));
  try {
    const button = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent?.includes("+1 认同"));
    assert.ok(button);
    await act(async () => { button.click(); });
    assert.match(mounted.container.querySelector('[role="alert"]')?.textContent ?? "", /异常响应结构/);
    assert.doesNotMatch(mounted.container.textContent ?? "", /已认同/);
    assert.equal(button.disabled, false);
  } finally {
    await mounted.unmount();
  }
});

test("#2008 observability panel filters search/status locally and resets historical version when unchecked", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const histVersionId = "00000000-0000-4000-8000-000000000009";
  const mounted = await mount(
    createElement(RuntimeImageToolsObservabilityPanel, {
      fetcher: async (params) => {
        calls.push({ ...params });
        const histVersion = {
          ...OBS_FIXTURE.versions[0]!,
          runtime_image_version_id: histVersionId,
          version: "0.9.0",
          is_current_latest_trusted: false,
        };
        if (params?.versionId === histVersionId) {
          return {
            ...OBS_FIXTURE,
            versions: [histVersion],
            items: OBS_FIXTURE.items.map((item) => ({
              ...item,
              runtime_image_version_id: histVersionId,
              version: "0.9.0",
              is_current_latest_trusted: false,
            })),
          };
        }
        if (params?.includeHistorical) {
          return {
            ...OBS_FIXTURE,
            versions: [
              ...OBS_FIXTURE.versions,
              histVersion,
            ],
          };
        }
        return OBS_FIXTURE;
      },
    }),
  );
  try {
    assert.equal(calls.length, 1);
    const searchInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="搜索镜像工具"]')!;
    assert.ok(searchInput);
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(searchInput, "nmap");
      searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.equal(calls.length, 1, "search typing must filter locally without re-fetching");
    assert.equal(mounted.container.querySelectorAll("tbody tr").length, 1);
    assert.match(mounted.container.querySelector("tbody")!.textContent ?? "", /nmap/);

    await act(async () => {
      setValue.call(searchInput, "");
      searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.equal(mounted.container.querySelectorAll("tbody tr").length, 2);

    // 切换观测状态筛选同样不重复发请求
    const statusTrigger = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="筛选观测状态"]')!;
    await act(async () => {
      statusTrigger.click();
    });
    const usedOption = [...mounted.document.querySelectorAll<HTMLButtonElement>('[role="option"], button')].find(
      (el) => el.textContent?.trim() === "已观测使用",
    );
    assert.ok(usedOption);
    await act(async () => {
      usedOption.click();
    });
    assert.equal(calls.length, 1, "status filter must filter locally without re-fetching");
    assert.equal(mounted.container.querySelectorAll("tbody tr").length, 1);
    assert.match(mounted.container.querySelector("tbody")!.textContent ?? "", /jq/);

    // 勾选历史版本 → 选中历史版本 → 取消勾选历史版本 → versionId 重置为 undefined
    const histCheckbox = [...mounted.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')][0]!;
    await act(async () => {
      histCheckbox.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(calls.at(-1)?.includeHistorical, true);

    const versionTrigger = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="筛选镜像版本"]')!;
    await act(async () => {
      versionTrigger.click();
    });
    const histOption = [...mounted.document.querySelectorAll<HTMLButtonElement>('[role="option"], button')].find(
      (el) => el.textContent?.includes("0.9.0"),
    );
    assert.ok(histOption);
    await act(async () => {
      histOption.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(calls.at(-1)?.versionId, histVersionId);
    const histBodyText = mounted.container.querySelector("tbody")?.textContent ?? "";
    assert.match(histBodyText, /0\.9\.0/);
    assert.doesNotMatch(histBodyText, /1\.0\.0/);

    await act(async () => {
      histCheckbox.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(calls.at(-1)?.includeHistorical, false);
    assert.equal(calls.at(-1)?.versionId, undefined);
    assert.match(versionTrigger.textContent ?? "", /全部版本/);
    const restoredBodyText = mounted.container.querySelector("tbody")?.textContent ?? "";
    assert.match(restoredBodyText, /1\.0\.0/);
    assert.doesNotMatch(restoredBodyText, /0\.9\.0/);
    assert.doesNotMatch(mounted.container.textContent ?? "", /0\.9\.0/);
  } finally {
    await mounted.unmount();
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { ALL_PLATFORM_TOOLS, type PlatformToolName } from "@deepsonar/shared-types";
import {
  PLATFORM_TOOL_GROUPS,
  PLATFORM_TOOL_META,
  countChangedPlatformTools,
  groupAllowedPlatformTools,
  toggleToolGroup,
} from "./platform-tool-groups";

test("7 个能力域完整覆盖全部平台工具（含 read_project_memory）且零重复", () => {
  const seen = new Set<PlatformToolName>();
  const groupIds = new Set(PLATFORM_TOOL_GROUPS.map((g) => g.id));
  assert.equal(PLATFORM_TOOL_GROUPS.length, 7);

  for (const tool of ALL_PLATFORM_TOOLS) {
    const meta = PLATFORM_TOOL_META[tool];
    assert.ok(meta, `缺少工具元数据：${tool}`);
    assert.ok(groupIds.has(meta.group), `工具 ${tool} 引用了未知分组 ${meta.group}`);
    assert.ok(meta.title.trim().length > 0, `工具 ${tool} 缺少中文标题`);
    assert.ok(meta.summary.trim().length > 0, `工具 ${tool} 缺少简短说明`);
    assert.equal(seen.has(tool), false, `工具 ${tool} 被重复登记`);
    seen.add(tool);
  }
  assert.ok(PLATFORM_TOOL_META.read_project_memory, "必须覆盖旧快照别名 read_project_memory");
  assert.equal(seen.size, ALL_PLATFORM_TOOLS.length);

  const grouped = groupAllowedPlatformTools(ALL_PLATFORM_TOOLS, {
    enabledSet: new Set(["mark_job_done"]),
  });
  const flattened = grouped.flatMap((g) => g.tools);
  assert.equal(flattened.length, ALL_PLATFORM_TOOLS.length);
  assert.equal(new Set(flattened).size, ALL_PLATFORM_TOOLS.length);
});

test("中英文搜索与状态筛选准确命中平台工具", () => {
  const available: PlatformToolName[] = [
    "mark_job_done",
    "request_human",
    "search_project_knowledge",
    "graph_query",
  ];
  const enabled = new Set<PlatformToolName>(["mark_job_done", "search_project_knowledge"]);
  const initial = new Set<PlatformToolName>(["mark_job_done"]);

  const byZh = groupAllowedPlatformTools(available, { query: "项目知识", enabledSet: enabled });
  assert.deepEqual(byZh.flatMap((g) => g.tools), ["search_project_knowledge"]);

  const byEn = groupAllowedPlatformTools(available, { query: "graph_query", enabledSet: enabled });
  assert.deepEqual(byEn.flatMap((g) => g.tools), ["graph_query"]);

  const byChanged = groupAllowedPlatformTools(available, {
    statusFilter: "changed",
    enabledSet: enabled,
    initialEnabledSet: initial,
  });
  assert.deepEqual(byChanged.flatMap((g) => g.tools), ["search_project_knowledge"]);
  assert.equal(countChangedPlatformTools(available, initial, enabled), 1);
});

test("toggleToolGroup 批量启停跳过终态必需工具", () => {
  const required = new Set<PlatformToolName>(["mark_job_done"]);
  const groupTools: PlatformToolName[] = ["mark_job_done", "ack_human_message", "request_human"];
  const off = toggleToolGroup(
    { mark_job_done: true, ack_human_message: true, request_human: true },
    groupTools,
    required,
    false,
  );
  assert.equal(off.mark_job_done, true, "必需工具不得被批量关闭");
  assert.equal(off.ack_human_message, false);
  assert.equal(off.request_human, false);

  const on = toggleToolGroup(off, groupTools, required, true);
  assert.equal(on.mark_job_done, true);
  assert.equal(on.ack_human_message, true);
  assert.equal(on.request_human, true);
});

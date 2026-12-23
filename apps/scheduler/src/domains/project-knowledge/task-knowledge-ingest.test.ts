import assert from "node:assert/strict";
import test from "node:test";
import { extractTaskScopeTags, ingestibleSuggestions, mergeTaskKeywords, TASK_SCOPE_SHORT_TAG_MAX_CHARS, taskKnowledgeLogicalKey } from "./task-knowledge-ingest.js";

const memory = { kind: "memory" as const, title: "构建要先升 SDK", scope: "ohos 构建",
  content: "1.x 先升 SDK 再打包", evidence_refs: [{ kind: "fact" as const, ref: "11111111-1111-4111-8111-111111111111" }] };
const skill = { kind: "skill" as const, title: "打包脚本", scope: "产物",
  content: "脚本内容", evidence_refs: [{ kind: "evidence" as const, ref: "22222222-2222-4222-8222-222222222222" }] };

test("#1219 任务沉淀的稳定逻辑键：同标题同键，空白与符号折叠，超长截断", () => {
  assert.equal(taskKnowledgeLogicalKey("构建要先升 SDK"), taskKnowledgeLogicalKey("构建要先升  SDK "));
  assert.equal(taskKnowledgeLogicalKey("构建要先升 SDK"), taskKnowledgeLogicalKey("构建要先升-SDK"));
  // 逻辑键要满足 knowledge 契约的 ASCII 形状，中文标题只留 'sdk' 这类可读片段。
  assert.equal(taskKnowledgeLogicalKey("构建要先升 SDK"), "task/sdk");
  for (const title of ["构建要先升 SDK", "构建", "a/b c", "  ", "x".repeat(400)])
    assert.match(taskKnowledgeLogicalKey(title), /^task\/[a-z0-9][a-z0-9._-]*$/u);
  assert.equal(taskKnowledgeLogicalKey("   "), "task/untitled");
  assert.ok(taskKnowledgeLogicalKey("x".repeat(400)).length <= 125);
});

test("#1219 只有 memory 沉淀进确定性入库路径，Skill 仍走显式送评", () => {
  assert.deepEqual(ingestibleSuggestions([memory, skill]), [memory]);
  assert.deepEqual(ingestibleSuggestions([skill]), []);
});

test("#1219 修订关键词：普通 scope 继承适用声明与旧关键词，显式 sw: 才替换版本限制", () => {
  // 只修正文、填普通 scope：既有的 16.0 限制与普通关键词都要留下。
  assert.deepEqual(mergeTaskKeywords(["sw:openharmony:16.0", "构建", "打包"], "构建说明"),
    ["sw:openharmony:16.0", "构建", "打包", "构建说明"]);
  // 显式改适用范围：替换版本声明，普通关键词仍继承。
  assert.deepEqual(mergeTaskKeywords(["sw:openharmony:15.0", "构建"], "sw:openharmony:16.0"),
    ["sw:openharmony:16.0", "构建"]);
  // 新建（没有既有条目）仍只写这次 scope；重复项去重；空白 scope 不产生空关键词。
  assert.deepEqual(mergeTaskKeywords([], "构建说明"), ["构建说明"]);
  assert.deepEqual(mergeTaskKeywords(["构建"], "构建"), ["构建"]);
  assert.deepEqual(mergeTaskKeywords(["sw:openharmony:16.0"], "   "), ["sw:openharmony:16.0"]);
  // 大小写不敏感：`SW:` 仍算显式声明，但要按规范小写落库，与检索侧识别规则一致。
  assert.deepEqual(mergeTaskKeywords(["sw:openharmony:15.0", "构建"], "SW:openharmony:16.0"),
    ["sw:openharmony:16.0", "构建"]);
  // 非法声明（"sw:"）：保留旧范围，不把它当成普通关键词，也不静默放宽成通用知识。
  assert.deepEqual(mergeTaskKeywords(["sw:openharmony:16.0", "构建"], "sw:"),
    ["sw:openharmony:16.0", "构建"]);
  // 历史大写声明读入时也规范化，避免检索侧按大小写漏判。
  assert.deepEqual(mergeTaskKeywords(["SW:openharmony:16.0"], "构建说明"),
    ["sw:openharmony:16.0", "构建说明"]);
  // 首次投稿就写错声明：不能落成空数组（空数组会被当成通用知识），保留成声明样式交给检索判未知。
  assert.deepEqual(mergeTaskKeywords([], "sw:"), ["sw:"]);
  assert.deepEqual(mergeTaskKeywords([], "sw::16.0"), ["sw::16.0"]);
});

test("#1790 extractTaskScopeTags 与 mergeTaskKeywords 分离结构化短标签与长句适用边界描述", () => {
  const longScope = "适用于 project-a Web 黑盒测试场景，覆盖网关 pre-auth 接口鉴权与敏感信息泄露核查（不适用于后台管理员态）";
  const parsed = extractTaskScopeTags(longScope);
  assert.deepEqual(parsed.declarations, []);
  assert.deepEqual(parsed.malformedDeclarations, []);
  assert.ok(parsed.tags.includes("project-a"));
  assert.ok(parsed.tags.includes("web"));
  assert.ok(parsed.tags.includes("pre-auth"));
  assert.ok(parsed.tags.some((tag) => tag.includes("敏感信息")));
  assert.equal(parsed.tags.includes(longScope.slice(0, 80)), false, "不得把整段 80 字 scope 原样塞进 keywords_json");
  for (const tag of parsed.tags) {
    assert.ok([...tag].length <= TASK_SCOPE_SHORT_TAG_MAX_CHARS, `短标签超长: ${tag}`);
  }

  // 多次调用混合 sw: 声明与长句，无正则状态污染
  assert.deepEqual(
    mergeTaskKeywords(["sw:openharmony:15.0", "旧标签"], "sw:openharmony:16.0，适用于网关 pre-auth 鉴权"),
    ["sw:openharmony:16.0", "旧标签", "网关", "pre-auth", "鉴权"],
  );
  assert.deepEqual(extractTaskScopeTags("sw:openharmony:16.0").declarations, ["sw:openharmony:16.0"]);
  assert.deepEqual(extractTaskScopeTags("sw:").malformedDeclarations, ["sw:"]);

  // 修订存量带 80 字旧 scope 的条目时，同时清理拆分为短标签
  const migrated = mergeTaskKeywords([longScope.slice(0, 80)], "补充 标签");
  assert.equal(migrated.includes(longScope.slice(0, 80)), false);
  assert.ok(migrated.includes("project-a"));
  assert.ok(migrated.includes("补充"));
  assert.ok(migrated.includes("标签"));
});

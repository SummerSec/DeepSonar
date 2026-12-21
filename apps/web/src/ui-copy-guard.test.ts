import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

const BANNED = [
  { label: "Issue 号", pattern: /#\d{3,4}/u },
  { label: "数学符号", pattern: /[⊆≠∈]/u },
  {
    label: "后端表名/内部包标识/字段名",
    pattern:
      /\b(?:agent_roles|global_role_configs|env_keys|audit_archive|deepsonar-platform-export|deepsonar-project-export)\b/u,
  },
];

/** 取 label / hint 里的可见文案；其余（id、类型、契约字段）不参与判断。 */
function visibleCopy(source: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  source.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(/(?:label|hint):\s*"([^"]*)"/gu)) out.push({ line: index + 1, text: match[1] });
  });
  return out;
}

test("#1438 导出面板可见文案不含 Issue 号、数学符号与后端内部标识", () => {
  for (const file of ["transfer-export.ts", "TransferPanel.tsx"]) {
    const copy = visibleCopy(read(file));
    assert.ok(copy.length > 0, `${file} 必须能取到可见文案`);
    for (const entry of copy) {
      for (const rule of BANNED) {
        assert.doesNotMatch(entry.text, rule.pattern, `${file}:${entry.line} 可见文案含${rule.label}：${entry.text}`);
      }
    }
  }
});

test("#1438 导入提示也不暴露内部包类型", () => {
  const panel = read("TransferPanel.tsx");
  const tips = [...panel.matchAll(/<HelpTip>([\s\S]*?)<\/HelpTip>/gu)].map((match) => match[1]);
  assert.ok(tips.length > 0, "TransferPanel 必须仍有导入提示");
  for (const tip of tips) {
    for (const literal of tip.matchAll(/"([^"]*)"/gu)) {
      for (const rule of BANNED) {
        assert.doesNotMatch(literal[1], rule.pattern, `导入提示含${rule.label}：${literal[1]}`);
      }
    }
  }
});

test("#1438 模块卡片只显示名称与一句用途，不再印英文模块 id", () => {
  const panel = read("TransferPanel.tsx");
  assert.doesNotMatch(panel, />\s*\{mod\.id\}\s*</u, "卡片不得把模块 id 当可见文本渲染");
  assert.match(panel, /\{mod\.hint\}/u, "卡片仍需渲染用途说明");
});

/** 只取实际渲染的 JSX 文本：取标签之间的文字，跳过表达式与注释段。 */
function renderedCopy(source: string): string {
  const root = Math.max(source.indexOf("return ("), source.indexOf("return <"));
  const jsx = source.slice(root < 0 ? 0 : root);
  const text: string[] = [];
  for (const match of jsx.matchAll(/>([^<>]+)</gu)) {
    const value = match[1].trim();
    if (!value || value.includes("{") || value.includes("}")) continue;
    text.push(value);
  }
  return text.join("\n");
}

test("#1438 任务创建面板可见文案不含 Issue 号、数学符号与后端内部标识", () => {
  const text = renderedCopy(read("components/TaskContractEditor.tsx"));
  assert.ok(text.length > 0, "必须能取到渲染文案，扫不到内容不算通过");
  assert.match(text, /任务契约 JSON/u, "表单标签必须被扫到");
  assert.match(text, /成果规则未知/u, "状态提示必须被扫到");
  for (const rule of BANNED) {
    assert.doesNotMatch(text, rule.pattern, `任务创建面板可见文案含${rule.label}`);
  }
});

test("下发任务与配置中心可见文案不含冗长宣导、Issue 号和内部变量名", () => {
  const tasksText = renderedCopy(read("pages/TasksPage.tsx"));
  assert.doesNotMatch(tasksText, /NEW INTENT|描述结果，而不是编排步骤|系统会从意图推导/u);
  assert.match(tasksText, /执行选项/u);
  assert.match(tasksText, /创建任务/u);

  const settingsText = renderedCopy(read("SettingsPanel.tsx"));
  assert.doesNotMatch(settingsText, /#\d{3,4}|只配这一项|本批未前端化|\bstallSec\b|\bshellCommandTimeoutSec\b|\bjobTokenMaxRequests\b/u);

  const imageAuthText = renderedCopy(read("components/ProjectRuntimeImageAuthority.tsx"));
  assert.doesNotMatch(imageAuthText, /\blist_available_runtime_images\b/u);

  const devicesText = renderedCopy(read("pages/DevicesPage.tsx"));
  assert.match(devicesText, /设备标识/u);
  assert.doesNotMatch(devicesText, /^transport$/mu);

  const usageText = renderedCopy(read("UsageLedgerBoard.tsx"));
  assert.doesNotMatch(usageText, /USAGE LEDGER/u);

  const handoffText = renderedCopy(read("pages/TaskCanvasRoute.tsx"));
  assert.doesNotMatch(handoffText, /TASK HANDOFF/u);

  const loginText = renderedCopy(read("pages/LoginPage.tsx"));
  assert.doesNotMatch(loginText, /CREATE FIRST ADMIN|SIGN IN/u);

  const knowledgeSource = read("components/knowledge/KnowledgeWorkbench.tsx");
  const knowledgeText = renderedCopy(knowledgeSource);
  assert.doesNotMatch(knowledgeSource, /kb-header-subtitle/u, "知识页标题下方不得渲染说明性副标题");
  assert.doesNotMatch(
    knowledgeText,
    /检索项目记忆与 Skill|在已授权项目范围内检索|按人工点赞与多维指标|按有用点赞排序/u,
    "知识页不得出现复述控件功能的整句说明文案",
  );
  for (const rule of BANNED) {
    assert.doesNotMatch(knowledgeText, rule.pattern, `知识工作台可见文案含${rule.label}`);
  }
});

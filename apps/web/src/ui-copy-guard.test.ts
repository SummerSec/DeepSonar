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

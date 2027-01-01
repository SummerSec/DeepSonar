import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const WEB_SRC_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = path.resolve(WEB_SRC_DIR, "../../..");

const BANNED_DEFENSIVE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "免责辩解词（不代表/不等同/不构成…授权）", pattern: /不代表|不等同|不构成[^\n"']{0,8}授权/u },
  { label: "反向指标辩解（非失败率/非未读/非未采用/非概率/非证据摘要）", pattern: /非失败率|非未读|非未采用|非概率|非证据摘要/u },
  { label: "冗长字段前缀（责任方：/缺失证据：/缺证：）", pattern: /责任方：|缺失证据：|缺证：/u },
  { label: "系统免责套话", pattern: /必须保留原状态|前端按钮不代表|不影响原任务状态|待核实网关用量未计入/u },
  { label: "配置页冗长规则说教", pattern: /仅作.*软偏好|下一次运行生效.*冻结到快照|只能进一步收紧|始终必需（/u },
  { label: "Skill 源登记免责套话", pattern: /登记成功不等于已可运行|首次读取将种子化历史引用/u },
  {
    label: "发现/任务/报告/账本冗长防御文案",
    pattern:
      /筛选覆盖本任务的全部发现|技术 confirmed 只能由|研究排序不改写|本条 profile 已冻结|该 profile 不强制使用|来源 Finding 与证据均保留|人工确认与发现的技术验证分别记录|期前只计笔数|禁止自动重放/u,
  },
  {
    label: "同义防御免责套话（不会自动安装/修改、不填 0、仅供决策/维护者参考、不证明安全）",
    pattern:
      /不会自动安装|不会自动修改|不会将失败结果显示为\s*0|不使用\s*0\s*代替未知|不填\s*0|不能据此判定未使用|仅供决策参考|仅供维护者参考|不证明工具安全/u,
  },
  {
    label: "空态/视图解释套话（会汇总/收存在这里、仅展示汇总/最近 N 条、当前为项目只读视角等）",
    pattern:
      /会汇总到这里|会收存在这里|当前不展示缓存结果|仅展示项目与按日汇总|仅展示最近\s*\d+\s*条|当前为项目只读视角；|当前仅显示[^\n"']{0,16}；/u,
  },
];

const BANNED_VISIBLE_INTERNAL_FIELDS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "内部状态/时间戳字段名", pattern: /root_status=|report_status=|\bstarted_at\b|\b(?:ended_at|reconciled_at)=/u },
];

test("告警时间字段不能作为内部键值对出现在界面文案中", () => {
  for (const field of ["ended_at", "reconciled_at"]) {
    assert.ok(BANNED_VISIBLE_INTERNAL_FIELDS.some(({ pattern }) => pattern.test(`告警 ${field}=时间`)));
  }
});

/** 剥离 TS/JS 注释（保留字符串内容），避免注释触发文案守卫误报。 */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(?:ts|tsx)$/u.test(entry) && !entry.includes(".test.")) {
      results.push(full);
    }
  }
  return results;
}

function extractStringLiterals(source: string): { line: number; text: string }[] {
  const clean = stripComments(source);
  const out: { line: number; text: string }[] = [];
  let i = 0;
  let line = 1;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const startLine = line;
      const quote = ch;
      let text = "";
      i += 1;
      while (i < clean.length && clean[i] !== quote) {
        if (clean[i] === "\\" && i + 1 < clean.length) {
          text += clean[i] + clean[i + 1];
          if (clean[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (clean[i] === "\n") line += 1;
        text += clean[i];
        i += 1;
      }
      i += 1;
      if (text.trim()) out.push({ line: startLine, text });
      continue;
    }
    if (ch === "`") {
      let chunkStartLine = line;
      let text = "";
      i += 1;
      while (i < clean.length && clean[i] !== "`") {
        if (clean[i] === "\\" && i + 1 < clean.length) {
          text += clean[i] + clean[i + 1];
          if (clean[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (clean[i] === "$" && clean[i + 1] === "{") {
          if (text.trim()) out.push({ line: chunkStartLine, text });
          text = "";
          i += 2;
          let depth = 1;
          let innerQuote: string | null = null;
          while (i < clean.length && depth > 0) {
            const c = clean[i];
            if (c === "\n") line += 1;
            if (innerQuote) {
              if (c === "\\" && i + 1 < clean.length) {
                if (clean[i + 1] === "\n") line += 1;
                i += 2;
                continue;
              }
              if (c === innerQuote) innerQuote = null;
              i += 1;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") {
              innerQuote = c;
              i += 1;
              continue;
            }
            if (c === "{") depth += 1;
            else if (c === "}") depth -= 1;
            i += 1;
          }
          chunkStartLine = line;
          continue;
        }
        if (clean[i] === "\n") line += 1;
        text += clean[i];
        i += 1;
      }
      i += 1;
      if (text.trim()) out.push({ line: chunkStartLine, text });
      continue;
    }
    i += 1;
  }
  return out;
}

function extractVisibleJsxText(source: string): { line: number; text: string }[] {
  const clean = stripComments(source);
  const out: { line: number; text: string }[] = [];
  const regex = />([^<>{}]+)</gu;
  for (const match of clean.matchAll(regex)) {
    const text = match[1].trim();
    if (!text) continue;
    const line = clean.slice(0, match.index ?? 0).split("\n").length;
    out.push({ line, text });
  }
  return out;
}

test("全站 Web 与任务诊断文案零防御性免责长文与内部字段泄露", () => {
  const files = [
    ...collectSourceFiles(WEB_SRC_DIR),
    path.join(REPO_ROOT, "apps/scheduler/src/domains/canvas/unfinished-diagnostic.ts"),
    path.join(REPO_ROOT, "apps/scheduler/src/domains/runtime-image/tool-observability.ts"),
    path.join(REPO_ROOT, "apps/scheduler/src/domains/runtime-image/tool-requests.ts"),
  ];
  const violations: string[] = [];
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file);
    const content = readFileSync(file, "utf8");
    const literals = extractStringLiterals(content);
    const jsxTexts = extractVisibleJsxText(content);
    for (const entry of [...literals, ...jsxTexts]) {
      for (const rule of BANNED_DEFENSIVE_PATTERNS) {
        if (rule.pattern.test(entry.text)) {
          violations.push(`${rel}:${entry.line} [${rule.label}] ${entry.text.slice(0, 120)}`);
        }
      }
    }
    // 内部字段名仅在含中文的可读文案或 JSX 文本中拦截，避免误杀 API 参数/对象键名。
    for (const entry of [...literals, ...jsxTexts]) {
      if (!/[\u4e00-\u9fff]/u.test(entry.text)) continue;
      for (const rule of BANNED_VISIBLE_INTERNAL_FIELDS) {
        if (rule.pattern.test(entry.text)) {
          violations.push(`${rel}:${entry.line} [${rule.label}] ${entry.text.slice(0, 120)}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `检测到被禁止的防御性免责文案：\n${violations.join("\n")}`);
});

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

test("镜像工具观测与需求面板不得平铺副标题、常展说明卡或泄露内部字段", () => {
  for (const file of [
    "components/runtime-images/RuntimeImageToolsObservabilityPanel.tsx",
    "components/runtime-images/RuntimeImageToolRequestsPanel.tsx",
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /<\/h2>\s*<p\b/u, `${file} 标题下方不得平铺说明性副标题`);
    assert.match(source, /<details\b/u, `${file} 口径说明必须收进折叠 <details>`);
    assert.doesNotMatch(source, /口径与边界说明|治理规则说明/u, `${file} 不得渲染常展说明卡片标题`);
  }

  const observabilitySource = readFileSync(
    path.join(REPO_ROOT, "apps/scheduler/src/domains/runtime-image/tool-observability.ts"),
    "utf8",
  );
  const requestsSource = readFileSync(
    path.join(REPO_ROOT, "apps/scheduler/src/domains/runtime-image/tool-requests.ts"),
    "utf8",
  );
  const obsNotesMatch = observabilitySource.match(
    /RUNTIME_IMAGE_TOOLS_OBSERVABILITY_DATA_NOTES[\s\S]*?\]\);/u,
  );
  const reqNotesMatch = requestsSource.match(
    /RUNTIME_IMAGE_TOOL_REQUESTS_DATA_NOTES[\s\S]*?\]\);/u,
  );
  assert.ok(obsNotesMatch, "必须找到 RUNTIME_IMAGE_TOOLS_OBSERVABILITY_DATA_NOTES");
  assert.ok(reqNotesMatch, "必须找到 RUNTIME_IMAGE_TOOL_REQUESTS_DATA_NOTES");
  const combinedNotes = `${obsNotesMatch[0]}\n${reqNotesMatch[0]}`;
  for (const token of ["uncollected", "no_runs", "request_id", "job_id", "actor_id"]) {
    assert.equal(combinedNotes.includes(token), false, `data_notes 不得泄露内部枚举或列名：${token}`);
  }
});

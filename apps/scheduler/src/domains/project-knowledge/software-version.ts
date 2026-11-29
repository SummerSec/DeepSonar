/**
 * #1219：知识条目的适用软件版本判定（无依赖，便于单测）。
 *
 * 条目用关键字声明适用范围，两种写法都接受：
 * - `sw:<software>:<version>`：带软件标识（推荐，同一项目里两个同名版本也能区分）
 * - `sw:<version>`：只约束版本，不限软件（历史写法，继续兼容）
 *
 * 判定结果三态：
 * - `applicable`：没有声明，或声明的软件/版本与可信上下文一致
 * - `inapplicable`：声明存在且与可信上下文冲突（默认推荐必须排除）
 * - `unknown`：条目有版本约束，但当前没有可信上下文，无法判断适用性
 *
 * 未知时不能当作适用：调用方（检索）把这类条目显式标成 `applicability:'unknown'`，
 * 由 Agent 自己决定要不要按历史参考，而不是让平台冒充「已验证适用」。
 */
export type ApplicabilityContext = { software?: string; version?: string };
export type Applicability = "applicable" | "inapplicable" | "unknown";

type Declaration = { software?: string; version: string };

/**
 * 统一声明写法：`sw:` 前缀大小写不敏感，返回小写的规范形式；不是合法声明时返回 null。
 * 写入侧与检索侧必须共用这一条规则，否则 `SW:` 或空声明会让受限条目被当成通用知识。
 */
export function canonicalDeclaration(value: string): string | null {
  const trimmed = value.trim();
  if (!/^sw:/iu.test(trimmed)) return null;
  const parts = trimmed.slice(3).split(":").map((part) => part.trim());
  if (parts.some((part) => part.length === 0)) return null;
  return parts.length === 1 ? `sw:${parts[0]!}` : `sw:${parts[0]!}:${parts.slice(1).join(":")}`;
}

/** 与写入侧共用同一解析：只有 canonicalDeclaration 认可的关键词才算声明。 */
function declarations(keywords: readonly string[] | undefined): Declaration[] {
  const found: Declaration[] = [];
  for (const keyword of keywords ?? []) {
    const canonical = canonicalDeclaration(keyword);
    if (!canonical) continue;
    const parts = canonical.slice(3).split(":");
    if (parts.length >= 2) found.push({ software: parts[0]!, version: parts.slice(1).join(":") });
    else found.push({ version: parts[0]! });
  }
  return found;
}

/** 声明写错（如 `sw:`、`sw::16.0`）不等于「没有声明」，不能当通用知识。 */
export function hasMalformedDeclaration(keywords: readonly string[] | undefined): boolean {
  return (keywords ?? []).some((keyword) => {
    const trimmed = keyword.trim();
    return /^sw:/iu.test(trimmed) && canonicalDeclaration(trimmed) === null;
  });
}

export function evaluateApplicability(
  keywords: readonly string[] | undefined,
  context: ApplicabilityContext,
): Applicability {
  const declared = declarations(keywords);
  // 没有声明才是通用；声明写错只能算未知，绝不冒充适用。
  if (declared.length === 0) return hasMalformedDeclaration(keywords) ? "unknown" : "applicable";
  const software = (context.software ?? "").trim();
  const version = (context.version ?? "").trim();
  // 逐条声明判定，再按「任一适用→适用；否则任一无从判断→未知；否则不适用」聚合。
  // 软件冲突必须先判：已知目标是 OpenHarmony、条目声明 sw:android:* 时，
  // 即使缺版本上下文也是**明确不适用**，不能让 Android 专用知识出现在结果里。
  const verdicts = declared.map((entry): Applicability => {
    if (entry.software && software && entry.software !== software) return "inapplicable";
    if (!version) return "unknown";
    if (entry.version !== version) return "inapplicable";
    // 版本对上了但不知道目标软件时仍是未知，不能冒充「已验证适用」。
    if (!entry.software || !software) return software ? "applicable" : "unknown";
    return "applicable";
  });
  if (verdicts.includes("applicable")) return "applicable";
  if (verdicts.includes("unknown")) return "unknown";
  return "inapplicable";
}

/** 只有「显式声明且与可信上下文一致」才算已验证适用；未知不冒充适用。 */
export function appliesToSoftwareVersion(
  keywords: readonly string[] | undefined,
  softwareVersion: string,
): boolean {
  return evaluateApplicability(keywords, { version: softwareVersion }) !== "inapplicable";
}

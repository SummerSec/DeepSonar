/**
 * File-size / max-lines gate (Issue #544).
 *
 * Ratchet: grandfathered maxLines may only decrease (--update). Raising a
 * ceiling fails CI. New files over class hard limits fail immediately.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { z } from "zod";

export const MANIFEST_SCHEMA = "deepsonar.file-size/v1";
export const MANIFEST_RELATIVE = "apps/scheduler/src/file-size.manifest.json";

const limitsSchema = z.strictObject({
  logicSoft: z.int().positive(),
  logicHard: z.int().positive(),
  webComponentSoft: z.int().positive(),
  contractHard: z.int().positive(),
});
const entrySchema = z.strictObject({
  class: z.enum(["logic", "web", "contract"]),
  maxLines: z.int().positive(),
  issue: z.string({ error: "grandfathered entry missing issue" }).regex(/^#\d+$/),
});
const manifestSchema = z.strictObject({
  schema: z.literal(MANIFEST_SCHEMA),
  limits: limitsSchema,
  contractPaths: z.array(z.string().min(1)),
  grandfathered: z.record(z.string(), entrySchema),
});

export type FileSizeLimits = z.infer<typeof limitsSchema>;
export type GrandfatheredEntry = z.infer<typeof entrySchema>;
export type FileSizeClass = GrandfatheredEntry["class"];
export type FileSizeManifest = z.infer<typeof manifestSchema>;

type FileSizeBaseline = FileSizeManifest & {
  sources?: { extensions: ReadonlySet<string>; paths: ReadonlySet<string> };
};

export type GateFinding = {
  path: string;
  kind: "error" | "warn";
  message: string;
};

export type GateResult = {
  findings: GateFinding[];
  measured: Record<string, number>;
};

export const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".sql", ".py"]);
const GENERATED_MARKER = /^(?:@|code |this file (?:is |was )?)?(?:auto[- ]?)?generated\b|\bDO NOT EDIT\b|自动生成/i;
const EXCLUDED_DIR_SEGMENTS = new Set(["node_modules", "dist", "build"]);

export function repoRootFromModuleUrl(moduleUrl: string = import.meta.url): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  return path.resolve(here, "../../..");
}

export function loadManifest(manifestPath: string): FileSizeManifest {
  return manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
}

export function countLines(content: string): number {
  if (content.length === 0) return 0;
  return (content.match(/\n/g) ?? []).length;
}

export function isExcludedPath(relPosix: string): boolean {
  return relPosix.split("/").some((segment) => EXCLUDED_DIR_SEGMENTS.has(segment));
}

export function hasSourceExtension(relPosix: string): boolean {
  return SOURCE_EXTENSIONS.has(path.posix.extname(relPosix));
}

export function classifyPath(relPosix: string, contractPaths: readonly string[]): FileSizeClass {
  if (contractPaths.includes(relPosix)) return "contract";
  if (relPosix.startsWith("apps/web/") && relPosix.endsWith(".tsx") && !relPosix.includes(".test.")) {
    return "web";
  }
  return "logic";
}

export function hardLimitFor(fileClass: FileSizeClass, limits: FileSizeLimits): number {
  switch (fileClass) {
    case "web":
      return limits.webComponentSoft;
    case "contract":
      return limits.contractHard;
    default:
      return limits.logicHard;
  }
}

export function looksGenerated(content: string): boolean {
  for (const line of content.slice(0, 4000).split("\n")) {
    if (!line.trim()) continue;
    const comment = line.match(/^\s*(?:\/\/+|\/\*+|\*+|#|--)\s*(.*)$/);
    if (!comment) return false;
    if (GENERATED_MARKER.test(comment[1])) return true;
  }
  return false;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function listTrackedSourceFiles(root: string): string[] {
  return git(root, "ls-files", "-z")
    .split("\0")
    .filter(Boolean)
    .filter((rel) => !isExcludedPath(rel))
    .filter((rel) => hasSourceExtension(rel))
    .sort();
}

// v1 清单没有扩展名字段。只读取基线守卫中的字面量，不执行基线代码，也不从例外反推纳管范围。
function baselineExtensions(source: string): Set<string> {
  const file = ts.createSourceFile("file-size-gate.ts", source, ts.ScriptTarget.Latest);
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || name.text !== "SOURCE_EXTENSIONS") continue;
      if (!initializer || !ts.isNewExpression(initializer) || initializer.expression.getText(file) !== "Set") break;
      const list = initializer.arguments?.[0];
      if (!list || !ts.isArrayLiteralExpression(list) || !list.elements.length) break;
      const literals = list.elements.filter(ts.isStringLiteral);
      if (literals.length === list.elements.length) return new Set(literals.map((item) => item.text));
    }
  }
  throw new Error("无法从基线 file-size-gate.ts 读取 SOURCE_EXTENSIONS");
}

export function loadPreviousManifest(
  root: string,
  baseRef = process.env.FILE_SIZE_BASE_REF,
): FileSizeBaseline | null {
  const required = baseRef !== undefined || Boolean(process.env.CI);
  const refs = required ? [baseRef ?? "origin/main"] : ["origin/main", "main"];
  for (const ref of refs) {
    let commit: string;
    try {
      commit = git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
    } catch (cause) {
      if (!required) continue;
      throw new Error(`无法解析 file-size 基线 manifest 的引用：${ref}:${MANIFEST_RELATIVE}`, { cause });
    }
    try {
      const raw = git(root, "show", `${commit}:${MANIFEST_RELATIVE}`);
      const manifest = manifestSchema.parse(JSON.parse(raw));
      const source = git(root, "show", `${commit}:apps/scheduler/src/file-size-gate.ts`);
      const paths = git(root, "ls-tree", "-r", "--name-only", "-z", commit).split("\0");
      return { ...manifest, sources: { extensions: baselineExtensions(source), paths: new Set(paths) } };
    } catch (cause) {
      throw new Error(`无法读取或解析 file-size 基线 manifest：${ref}:${MANIFEST_RELATIVE}`, { cause });
    }
  }
  return null;
}

export function evaluateManifestShape(manifest: FileSizeManifest): GateFinding[] {
  const result = manifestSchema.safeParse(manifest);
  if (result.success) return [];
  return result.error.issues.map(({ path, message }) => ({
    path: path[0] === "grandfathered" ? String(path[1]) : MANIFEST_RELATIVE,
    kind: "error",
    message: `${path.join(".")}: ${message}`,
  }));
}

function evaluateRatchet(
  manifest: FileSizeManifest,
  previous: FileSizeBaseline,
  measured: Record<string, number>,
): GateFinding[] {
  const findings: GateFinding[] = [];
  for (const key of limitsSchema.keyof().options) {
    if (manifest.limits[key] > previous.limits[key]) {
      findings.push({
        path: MANIFEST_RELATIVE,
        kind: "error",
        message: `limits.${key} 不得从 ${previous.limits[key]} 调高到 ${manifest.limits[key]}`,
      });
    }
  }
  for (const [rel, entry] of Object.entries(manifest.grandfathered)) {
    const prior = previous.grandfathered[rel];
    if (prior) {
      if (entry.maxLines > prior.maxLines) {
        findings.push({
          path: rel,
          kind: "error",
          message: `maxLines raised from ${prior.maxLines} to ${entry.maxLines}; split the file, or (not allowed) raise the ceiling; lower with --update`,
        });
      }
      continue;
    }
    // 只有清单、没有基线源码和路径证据时，不能认定为首次纳管的存量文件。
    const ext = path.posix.extname(rel);
    if (!SOURCE_EXTENSIONS.has(ext) || !previous.sources?.paths.has(rel) || previous.sources.extensions.has(ext)) {
      findings.push({
        path: rel,
        kind: "error",
        message: "仅本次新增纳管扩展名的基线存量文件可以首次写入 grandfathered",
      });
    } else if (entry.maxLines > measured[rel]) {
      findings.push({
        path: rel,
        kind: "error",
        message: `new grandfathered maxLines (${entry.maxLines}) exceeds current line count (${measured[rel]}); record the exact current line count`,
      });
    }
  }
  return findings;
}

export function evaluateGate(options: {
  manifest: FileSizeManifest;
  previous: FileSizeBaseline | null;
  files: readonly string[];
  contentsByPath: Record<string, string>;
}): GateResult {
  const { manifest, previous, files, contentsByPath } = options;
  const findings = evaluateManifestShape(manifest);
  const measured: Record<string, number> = {};
  if (findings.length) return { findings, measured };

  for (const rel of manifest.contractPaths) {
    const content = contentsByPath[rel];
    if (content == null) {
      findings.push({ path: rel, kind: "error", message: "contractPaths entry is missing on disk" });
    } else if (previous && !previous.contractPaths.includes(rel) && !looksGenerated(content)) {
      findings.push({ path: rel, kind: "error", message: "新增 contractPaths 必须在文件头包含生成标记" });
    }
  }

  for (const [rel, entry] of Object.entries(manifest.grandfathered)) {
    if (entry.class !== "contract") continue;
    const content = contentsByPath[rel];
    if (content == null) {
      findings.push({ path: rel, kind: "error", message: "contract grandfathered path is missing on disk" });
      continue;
    }
    if (!manifest.contractPaths.includes(rel) && !looksGenerated(content)) {
      findings.push({
        path: rel,
        kind: "error",
        message:
          "contract class requires a generated marker (generated / DO NOT EDIT / 自动生成) or an entry in contractPaths — do not reclassify logic files as contract to bypass the gate",
      });
    }
  }

  for (const rel of files) {
    const content = contentsByPath[rel];
    if (content == null) continue;
    const lines = countLines(content);
    measured[rel] = lines;
    const entry = manifest.grandfathered[rel];

    if (entry) {
      if (lines > entry.maxLines) {
        findings.push({
          path: rel,
          kind: "error",
          message: `split the file, or (not allowed) raise maxLines; lower the ceiling with --update (lines=${lines} maxLines=${entry.maxLines})`,
        });
      }
      continue;
    }

    const fileClass = classifyPath(rel, manifest.contractPaths);
    const hard = hardLimitFor(fileClass, manifest.limits);
    if (lines > hard) {
      findings.push({
        path: rel,
        kind: "error",
        message: `new/ungrandfathered ${fileClass} file exceeds hard limit ${hard} (lines=${lines}); split before merge`,
      });
      continue;
    }

    if (fileClass === "logic" && lines >= manifest.limits.logicSoft && lines <= manifest.limits.logicHard) {
      findings.push({
        path: rel,
        kind: "warn",
        message: `approaching logic hard limit ${manifest.limits.logicHard} (lines=${lines}, soft=${manifest.limits.logicSoft})`,
      });
    }
  }

  for (const rel of Object.keys(manifest.grandfathered)) {
    if (!(rel in measured)) {
      findings.push({
        path: rel,
        kind: "error",
        message: "grandfathered path is not present in the tracked source set",
      });
    }
  }

  if (previous) findings.push(...evaluateRatchet(manifest, previous, measured));
  return { findings, measured };
}

export function runRepoGate(root: string, manifestPath: string): GateResult {
  const manifest = loadManifest(manifestPath);
  const files = listTrackedSourceFiles(root);
  const contentsByPath: Record<string, string> = {};
  for (const rel of files) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    contentsByPath[rel] = readFileSync(abs, "utf8");
  }
  for (const rel of [...manifest.contractPaths, ...Object.keys(manifest.grandfathered)]) {
    if (rel in contentsByPath) continue;
    const abs = path.join(root, rel);
    if (existsSync(abs)) contentsByPath[rel] = readFileSync(abs, "utf8");
  }
  const previous = loadPreviousManifest(root);
  return evaluateGate({
    manifest,
    previous,
    files: [...new Set([...files, ...Object.keys(contentsByPath)])].sort(),
    contentsByPath,
  });
}

export function updateManifestRatchet(
  root: string,
  manifestPath: string,
): { changed: string[]; rejected: string[] } {
  const manifest = loadManifest(manifestPath);
  const changed: string[] = [];
  const rejected: string[] = [];

  for (const [rel, entry] of Object.entries(manifest.grandfathered)) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) {
      rejected.push(`${rel}: missing on disk`);
      continue;
    }
    const lines = countLines(readFileSync(abs, "utf8"));
    if (lines < entry.maxLines) {
      const previous = entry.maxLines;
      entry.maxLines = lines;
      changed.push(`${rel}: ${previous} → ${lines}`);
    } else if (lines > entry.maxLines) {
      rejected.push(
        `${rel}: lines ${lines} > maxLines ${entry.maxLines} (split the file; raising is not allowed)`,
      );
    }
  }

  if (rejected.some((line) => line.includes("raising is not allowed"))) {
    return { changed: [], rejected };
  }

  const next = {
    schema: manifest.schema,
    limits: manifest.limits,
    contractPaths: manifest.contractPaths,
    grandfathered: Object.fromEntries(
      Object.entries(manifest.grandfathered).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { changed, rejected };
}

function main(argv: string[]): void {
  const root = repoRootFromModuleUrl();
  const manifestPath = path.join(root, MANIFEST_RELATIVE);
  if (argv.includes("--update")) {
    const { changed, rejected } = updateManifestRatchet(root, manifestPath);
    for (const line of changed) console.log(`updated: ${line}`);
    for (const line of rejected) console.error(`rejected: ${line}`);
    if (rejected.length > 0) {
      process.exitCode = 1;
      return;
    }
    if (changed.length === 0) console.log("file-size manifest already tight; nothing to ratchet");
    return;
  }

  const result = runRepoGate(root, manifestPath);
  for (const finding of result.findings) {
    const prefix = finding.kind === "error" ? "error" : "warn";
    console[finding.kind === "error" ? "error" : "warn"](`${prefix}: ${finding.path}: ${finding.message}`);
  }
  const errors = result.findings.filter((f) => f.kind === "error");
  if (errors.length > 0) {
    console.error(`file-size gate failed with ${errors.length} error(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `file-size gate passed (${Object.keys(result.measured).length} files; ${
      result.findings.filter((f) => f.kind === "warn").length
    } warning(s))`,
  );
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const self = path.resolve(fileURLToPath(import.meta.url));
if (entry === self) {
  main(process.argv.slice(2));
}

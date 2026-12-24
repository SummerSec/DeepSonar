import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { setSharedAssetBlobStoreForTests, sharedAssetBlobUri, type BlobStore } from "./blob-store/index.js";
import { contentHashOf, type SourceModule } from "./skill-sources.js";
import { encodeSkillSourceManifest, freezeJobSkillCatalog } from "./job-skill-catalog.js";
import { canonical, sha256 } from "./domains/project-knowledge/types.js";
import {
  SKILL_INDEX_DEFAULT_MAX_BYTES,
  formatProgressiveSkillIndex,
  isEligibleForProgressiveSkillIndex,
  loadJobProgressiveSkillIndexPrompt,
} from "./job-skill-index.js";
import { composeRolePrompt, buildWorkerRolePromptParts, measurePromptPrefixLcp } from "./role-prompt-prefix.js";

const PROJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SOURCE_A = "11111111-1111-4111-8111-111111111111";
const SOURCE_B = "22222222-2222-4222-8222-222222222222";

function makeSkill(id: string, name: string, description: string, secretBody: string): SourceModule {
  return {
    id,
    kind: "skill",
    plugin: "(root)",
    name,
    description,
    files: { "SKILL.md": `---\nname: ${name}\ndescription: ${description}\n---\n${secretBody}` },
  };
}

test("formatProgressiveSkillIndex 域无关按任务目标排序、严守字节上限且绝不泄露正文", () => {
  const entries = [
    { selector: `${SOURCE_A}:skills/bb-web-auth`, name: "bb-web-auth", description: "Web 认证会话与越权测试方法" },
    { selector: `${SOURCE_A}:skills/mobile-app-audit`, name: "mobile-app-audit", description: "Android APK / iOS IPA / OpenHarmony HAP 移动客户端审计流程" },
    { selector: `${SOURCE_A}:skills/native-fuzz-repro`, name: "native-fuzz-repro", description: "C/C++ ELF 二进制逆向、libFuzzer 与 ASan 崩溃复现" },
    { selector: `${SOURCE_A}:skills/deepsonar-hub-orchestration`, name: "deepsonar-hub-orchestration", description: "Hub 自治指挥与收口门规范" },
  ];

  // 移动端任务优先把 mobile-app-audit 排到首位
  const mobilePrompt = formatProgressiveSkillIndex(entries, {
    contextText: "请对目标 Android APK 移动客户端做静态反编译与导出组件审计",
    roleName: "audit",
  });
  const mobileLines = mobilePrompt.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(mobileLines.length, 4);
  assert.match(mobileLines[0]!, /mobile-app-audit/);

  // 二进制逆向/Fuzz 任务优先把 native-fuzz-repro 排到首位
  const nativePrompt = formatProgressiveSkillIndex(entries, {
    contextText: "分析目标 ELF 二进制解析器并构造 libFuzzer ASan 崩溃样本",
    roleName: "test",
  });
  const nativeLines = nativePrompt.split("\n").filter((line) => line.startsWith("- "));
  assert.match(nativeLines[0]!, /native-fuzz-repro/);

  // Hub 角色自然优先把 hub 编排 Skill 排前
  const hubPrompt = formatProgressiveSkillIndex(entries, {
    contextText: "拆解任务并监控画布收口",
    roleName: "hub_reason",
  });
  const hubLines = hubPrompt.split("\n").filter((line) => line.startsWith("- "));
  assert.match(hubLines[0]!, /deepsonar-hub-orchestration/);

  // 字节预算与条目预算硬封顶
  const many = Array.from({ length: 60 }, (_, idx) => ({
    selector: `${SOURCE_A}:skills/skill-${String(idx).padStart(2, "0")}`,
    name: `skill-${String(idx).padStart(2, "0")}`,
    description: `用于多领域安全测试与验证方法编号 ${idx}，覆盖不同目标形态的边界检查与证据留存`,
  }));
  const bounded = formatProgressiveSkillIndex(many, { maxItems: 20, maxBytes: 1200 });
  assert.ok(Buffer.byteLength(bounded, "utf8") <= 1200);
  assert.match(bounded, /已按预算折叠/);
  assert.ok(Buffer.byteLength(formatProgressiveSkillIndex(many), "utf8") <= SKILL_INDEX_DEFAULT_MAX_BYTES);
});

test("loadJobProgressiveSkillIndexPrompt 遵循冻结目录、实时撤销与盲审/权限隔离，绝不注入 SKILL.md 正文", async () => {
  const blobs = new Map<string, Buffer>();
  const store: BlobStore = {
    kind: "fs",
    put: async (key, bytes) => { blobs.set(key, Buffer.from(bytes)); },
    get: async (key) => {
      const val = blobs.get(key);
      if (!val) throw new Error("missing");
      return Buffer.from(val);
    },
    exists: async (key) => blobs.has(key),
    materializeLocal: async () => { throw new Error("unused"); },
  };
  setSharedAssetBlobStoreForTests(store);

  const secretBodyA = "SECRET_SKILL_BODY_SHOULD_NEVER_ENTER_PROMPT_ALPHA";
  const secretBodyB = "SECRET_SKILL_BODY_SHOULD_NEVER_ENTER_PROMPT_BETA";
  const sources = [
    {
      source_instance_id: SOURCE_A,
      id: SOURCE_A,
      name: "Official",
      enabled: true,
      trust_status: "trusted",
      last_commit_sha: "c1",
      last_content_hash: "",
      catalog_json: [makeSkill("skills/wb-source-audit", "wb-source-audit", "白盒源码污点与鉴权审计方法", secretBodyA)],
      catalog_snapshot_hash: null as string | null,
      revocation_epoch: "0",
      synced_at: "2026-12-01T00:00:00.000Z",
    },
    {
      source_instance_id: SOURCE_B,
      id: SOURCE_B,
      name: "Revocable",
      enabled: true,
      trust_status: "trusted",
      last_commit_sha: "c2",
      last_content_hash: "",
      catalog_json: [makeSkill("skills/revoked-skill", "revoked-skill", "将被撤销的外部 Skill", secretBodyB)],
      catalog_snapshot_hash: null as string | null,
      revocation_epoch: "0",
      synced_at: "2026-12-01T00:00:00.000Z",
    },
  ];
  for (const source of sources) {
    source.last_content_hash = contentHashOf(source.catalog_json);
    const bytes = encodeSkillSourceManifest({
      sourceId: source.id,
      commitSha: source.last_commit_sha,
      catalog: source.catalog_json,
    });
    const hash = createHash("sha256").update(bytes).digest("hex");
    source.catalog_snapshot_hash = hash;
    blobs.set(sharedAssetBlobUri(hash), bytes);
  }

  const db = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?");
    if (query.includes("FROM skill_sources ss") && query.includes("ORDER BY")) {
      return sources
        .filter((s) => s.enabled && s.trust_status === "trusted")
        .map((s) => ({
          ...s,
          module_count: s.catalog_json.length,
          source_update_pending: false,
          project_revocation_epoch: "0",
        }));
    }
    if (query.includes("FROM skill_sources ss") && query.includes("WHERE ss.id =")) {
      const found = sources.find((s) => s.id === values[1]);
      return found ? [{ ...found, project_revocation_epoch: "0", project_enabled: true }] : [];
    }
    throw new Error(`unexpected query: ${query}`);
  }) as Parameters<typeof freezeJobSkillCatalog>[0];

  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    // 模拟 SOURCE_B 在 Job 创建后被实时撤销
    sources[1]!.enabled = false;
    sources[1]!.revocation_epoch = "1";

    const projectEntries = [{
      item_id: "33333333-3333-4333-8333-333333333333",
      owner_project_id: PROJECT,
      version_id: "44444444-4444-4444-8444-444444444444",
      version: 1,
      kind: "skill" as const,
      hash: "e".repeat(64),
      title: "project-custom-protocol",
      logical_key: "custom-proto",
      keywords: ["grpc", "binary", "auth"],
    }];
    const projectCatalog = { entries: projectEntries, hash: sha256(canonical(projectEntries)) };

    const prompt = await loadJobProgressiveSkillIndexPrompt(
      db,
      {
        projectId: PROJECT,
        jobType: "audit",
        roleName: "audit",
        contextText: "审计目标源码鉴权与 gRPC 协议处理",
        controlToolNames: ["search_skills", "pull_skill"],
        snapshot: { job_skill_catalog: frozen, project_knowledge_catalog: projectCatalog },
      },
      {
        loadProjectSkills: async () => [{
          selector: `project:${projectEntries[0]!.item_id}@1`,
          source_id: PROJECT,
          module_id: "custom-proto",
          plugin: "project",
          name: "project-custom-protocol",
          description: "grpc binary auth",
          content_hash: "e".repeat(64),
          commit_sha: null,
        }],
      },
    );

    assert.match(prompt, /wb-source-audit/);
    assert.match(prompt, /project:33333333-3333-4333-8333-333333333333@1 \| project-custom-protocol \| grpc binary auth/);
    assert.equal(prompt.includes("revoked-skill"), false, "已撤销的 Skill 源不得出现在索引");
    assert.equal(prompt.includes(secretBodyA), false, "不得将 SKILL.md 正文注入首轮提示词");
    assert.equal(prompt.includes(secretBodyB), false);

    // 盲审、报告、治理作业与无 pull_skill 权限作业不得获得 Skill 索引
    for (const isolatedType of ["verify_finding", "independent_review", "report", "goal_dispatcher"]) {
      assert.equal(
        isEligibleForProgressiveSkillIndex({
          jobType: isolatedType,
          roleName: isolatedType,
          controlToolNames: ["search_skills", "pull_skill"],
        }),
        false,
      );
    }
    assert.equal(
      isEligibleForProgressiveSkillIndex({
        jobType: "audit",
        roleName: "audit",
        hasKnowledgeAssignment: true,
        controlToolNames: ["search_skills", "pull_skill"],
      }),
      false,
    );
    assert.equal(
      isEligibleForProgressiveSkillIndex({
        jobType: "audit",
        roleName: "audit",
        controlToolNames: ["search_skills"],
      }),
      false,
      "缺少 pull_skill 授权时不得提示拉取 Skill",
    );

    // 放进动态尾段时，跨轮 Skill 列表变化不破坏静态前缀缓存
    const worker1 = buildWorkerRolePromptParts({
      isAudit: true,
      workerPrompt: "审计 A",
      graphYaml: "rev: 1",
      taskGoal: "目标 A",
    });
    const worker2 = buildWorkerRolePromptParts({
      isAudit: true,
      workerPrompt: "审计 B",
      graphYaml: "rev: 2",
      taskGoal: "目标 B",
    });
    const r1 = composeRolePrompt({
      roleKind: "audit",
      roleStaticPrefix: worker1.staticPrefix,
      commonStaticPrefix: ["公共静态规则"],
      dynamicSuffix: [...worker1.dynamicSuffix, prompt],
    }).prompt;
    const r2 = composeRolePrompt({
      roleKind: "audit",
      roleStaticPrefix: worker2.staticPrefix,
      commonStaticPrefix: ["公共静态规则"],
      dynamicSuffix: [...worker2.dynamicSuffix, ""],
    }).prompt;
    const lcp = measurePromptPrefixLcp(r1, r2);
    assert.equal(lcp.staticPrefixIdentical, true);
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  contentHashOf,
  listAvailableSkillsFromCatalog,
  parseSkillFrontmatterRequires,
  pullSkillFromCatalog,
  type SkillSourceCatalogView,
} from "./skill-sources.js";

const sourceId = "11111111-1111-4111-8111-111111111111";
const skill = {
  id: "whitebox/authz",
  kind: "skill" as const,
  plugin: "whitebox",
  name: "authz",
  description: "Authorization review workflow",
  files: { "SKILL.md": "# authz\n", "references/checklist.md": "check" },
};
const sources: SkillSourceCatalogView[] = [{
  id: sourceId,
  last_commit_sha: "abc123",
  catalog: [skill, { ...skill, id: "whitebox/command", kind: "command", name: "command", files: { "command.md": "run" } }],
}];

test("Agent Skill catalog lists concrete pull selectors and hashes", () => {
  const result = listAvailableSkillsFromCatalog(sources);
  assert.equal(result.total, 1);
  assert.equal(result.skills[0]?.selector, `${sourceId}:whitebox/authz`);
  assert.equal(result.skills[0]?.content_hash, contentHashOf([skill]));
});

test("pull_skill returns bounded files only after the hash matches", () => {
  const hash = contentHashOf([skill]);
  const result = pullSkillFromCatalog(sources, `${sourceId}:whitebox/authz`, hash);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.skill.files["SKILL.md"], "# authz\n");
    assert.equal(result.skill.commit_sha, "abc123");
  }
  assert.equal(pullSkillFromCatalog(sources, `${sourceId}:whitebox/authz`, "0".repeat(64)).ok, false);
});

test("pull_skill rejects broad selectors and unknown modules", () => {
  assert.equal(pullSkillFromCatalog(sources, `${sourceId}:source:*`, contentHashOf([skill])).ok, false);
  assert.equal(pullSkillFromCatalog(sources, `${sourceId}:whitebox/missing`, "0".repeat(64)).ok, false);
});

test("#1873 listAvailableSkillsFromCatalog supports multi-word CJK+English search with deterministic ranking", () => {
  const richSources: SkillSourceCatalogView[] = [{
    id: sourceId,
    last_commit_sha: "abc123",
    catalog: [
      skill,
      {
        id: "whitebox/pre-auth-ssrf",
        kind: "skill",
        plugin: "whitebox",
        name: "web-ssrf",
        description: "登录前 pre-auth 服务端请求伪造 SSRF 检测",
        files: { "SKILL.md": "# web-ssrf\n" },
      },
      {
        id: "ops/cleanup",
        kind: "skill",
        plugin: "ops",
        name: "disk-cleanup",
        description: "清理临时磁盘",
        files: { "SKILL.md": "# cleanup\n" },
      },
    ],
  }];
  const multi = listAvailableSkillsFromCatalog(richSources, { query: "whitebox pre_auth SSRF 检测" });
  assert.equal(multi.skills[0]?.name, "web-ssrf");
  assert.equal(multi.skills.some((item) => item.name === "disk-cleanup"), false);
  const exact = listAvailableSkillsFromCatalog(richSources, { query: "web-ssrf" });
  assert.equal(exact.skills[0]?.name, "web-ssrf");
});

test("parseSkillFrontmatterRequires parses inline arrays, YAML lists, depends_on, and sanitizes unsafe refs", () => {
  assert.deepEqual(
    parseSkillFrontmatterRequires("---\nname: a\nrequires: [defs, \"scoring\", 'defs']\n---\n# body"),
    ["defs", "scoring"],
  );
  assert.deepEqual(
    parseSkillFrontmatterRequires("---\r\nname: a\r\ndepends_on:\r\n  - core/defs\r\n  - scoring\r\ndescription: x\r\n---\r\n"),
    ["core/defs", "scoring"],
  );
  assert.deepEqual(
    parseSkillFrontmatterRequires("---\nname: a\nrequires: defs, other-uuid:cross-src, ../escape, bad\u0000ref, valid-ref\n---\n"),
    ["defs", "valid-ref"],
  );
  assert.deepEqual(
    parseSkillFrontmatterRequires("---\nname: a\nrequires: [defs, \"scoring\"] # core rules\n---\n# body"),
    ["defs", "scoring"],
  );
  assert.deepEqual(
    parseSkillFrontmatterRequires("---\nname: a\nrequires: [] # none\n---\n# body"),
    [],
  );
  assert.deepEqual(
    parseSkillFrontmatterRequires([
      "---",
      "name: a",
      "requires: # core deps",
      "  # comment inside list",
      "  - core/defs # definitions",
      "  - scoring",
      "---",
      "# body",
    ].join("\n")),
    ["core/defs", "scoring"],
  );
  assert.deepEqual(parseSkillFrontmatterRequires("# no frontmatter\nrequires: [defs]"), []);
});

test("pull_skill returns bounded same-source required_skills without cross-source leakage or hash changes", () => {
  const otherSourceId = "22222222-2222-4222-8222-222222222222";
  const defsSkill = {
    id: "domain/defs",
    kind: "skill" as const,
    plugin: "defs-plugin",
    name: "domain-defs",
    description: "Domain definitions and severity gates",
    files: { "SKILL.md": "---\nname: domain-defs\n---\n# defs\n" },
  };
  const scoringSkill = {
    id: "domain/scoring",
    kind: "skill" as const,
    plugin: "scoring-plugin",
    name: "scoring",
    description: "Scoring matrix",
    files: { "SKILL.md": "---\nname: scoring\n---\n# scoring\n" },
  };
  const rootOnlySkill = {
    id: "root/helper",
    kind: "skill" as const,
    plugin: "(root)",
    name: "root-helper",
    description: "Root-level skill must not be expanded via plugin fallback",
    files: { "SKILL.md": "---\nname: root-helper\n---\n# root\n" },
  };
  const pluginOnlySkill = {
    id: "bundle/other",
    kind: "skill" as const,
    plugin: "only-by-plugin",
    name: "bundle-other",
    description: "Must not match solely by plugin name",
    files: { "SKILL.md": "---\nname: bundle-other\n---\n# bundle\n" },
  };
  const entrySkill = {
    id: "web/check",
    kind: "skill" as const,
    plugin: "web",
    name: "web-check",
    description: "Web audit checklist",
    files: {
      "SKILL.md": [
        "---",
        "name: web-check",
        "requires:",
        "  - domain/defs",
        "  - scoring",
        "  - defs-plugin",
        "  - (root)",
        "  - only-by-plugin",
        "  - web/check",
        "  - whitebox/command",
        "  - missing-ref",
        `  - ${otherSourceId}:foreign/secret`,
        "---",
        "# web-check",
      ].join("\n"),
    },
  };
  const foreignOnlySkill = {
    id: "foreign/only",
    kind: "skill" as const,
    plugin: "foreign",
    name: "missing-ref",
    description: "Must never leak across sources",
    files: { "SKILL.md": "---\nname: missing-ref\n---\n# secret\n" },
  };
  const multiSources: SkillSourceCatalogView[] = [
    {
      id: sourceId,
      last_commit_sha: "abc123",
      catalog: [
        entrySkill,
        defsSkill,
        scoringSkill,
        rootOnlySkill,
        pluginOnlySkill,
        { ...defsSkill, id: "whitebox/command", kind: "command", name: "command", files: { "command.md": "run" } },
      ],
    },
    {
      id: otherSourceId,
      last_commit_sha: "def456",
      catalog: [foreignOnlySkill],
    },
  ];
  const hash = contentHashOf([entrySkill]);
  const pulled = pullSkillFromCatalog(multiSources, `${sourceId}:web/check`, hash);
  assert.equal(pulled.ok, true);
  if (pulled.ok) {
    assert.equal(pulled.skill.content_hash, hash);
    assert.deepEqual(
      pulled.required_skills?.map((item) => ({ selector: item.selector, content_hash: item.content_hash })),
      [
        { selector: `${sourceId}:domain/defs`, content_hash: contentHashOf([defsSkill]) },
        { selector: `${sourceId}:domain/scoring`, content_hash: contentHashOf([scoringSkill]) },
      ],
    );
  }
  const noDeps = pullSkillFromCatalog(multiSources, `${sourceId}:domain/defs`, contentHashOf([defsSkill]));
  assert.equal(noDeps.ok, true);
  if (noDeps.ok) {
    assert.equal("required_skills" in noDeps, false);
  }
});

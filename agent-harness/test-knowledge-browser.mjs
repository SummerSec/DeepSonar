#!/usr/bin/env node
/**
 * 知识三视角真实浏览器回归（#1472 / #1257 / #1609 P2-8）。
 *
 * 覆盖项目视角（/projects/:id/knowledge）、任务视角（/projects/:id/tasks/:canvasId?tab=report）
 * 与全局视角（/knowledge）：真实布局滚动与焦点恢复、键盘顺序、窄屏边界、连续修订（v1→v2→v3）、
 * 历史固定版本不可变性、UndoBar 慢响应/失败重试/手动关闭/跨返回目录存活，以及重载后的恢复入口。
 * 服务端提供有状态合成 /api/*，断言以服务端实际状态为准。
 */
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { launchBrowser, sendJson, sleep } from "./test-canvas-browser.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WEB_DIST_DIR = path.resolve(HERE, "../apps/web/dist");
const PROJECT_ID = "project-browser";
const PROJECT_B_ID = "project-browser-b";
const CANVAS_ID = "canvas-browser-1";
const NOW = "2026-11-26T00:00:00.000Z";

const PROJECTS = [
  { id: PROJECT_ID, name: "项目 A", description: "浏览器回归主项目", status: "active", created_at: NOW, updated_at: NOW },
  { id: PROJECT_B_ID, name: "项目 B", description: "跨项目知识回归项目", status: "active", created_at: NOW, updated_at: NOW },
];
const PROJECT_NAMES = new Map(PROJECTS.map((p) => [p.id, p.name]));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function makeItem(projectId, id, index, title, extra = {}) {
  return {
    id,
    project_id: projectId,
    kind: "memory",
    logical_key: id === "item-0" ? `key-${"history".repeat(20)}` : `key-${id}`,
    title: title ?? `条目 ${index}`,
    keywords_json: index === 5 ? ["auth", "sw:nginx:1.25"] : [],
    status: "active",
    active_version_id: `version-${id}-1`,
    version: 1,
    content_sha256: null,
    generation: 1,
    updated_at: NOW,
    summary: `${title ?? `条目 ${index}`} 的正文`,
    feedback: { total: index === 5 ? 6 : 0, success: index === 5 ? 5 : 0, failure: 0, inapplicable: 0, unrated: index === 5 ? 1 : 0 },
    usage: { available: true, reads: index === 5 ? 8 : 1, adoptions: index === 5 ? 4 : 0, hits: 3 },
    human_reviews: { up: index === 5 ? 3 : 0, down: 0, comment_count: 0, my_vote: null, my_comment: null },
    ...extra,
  };
}

function sortKnowledgeList(rows, sort, order = "desc") {
  const copy = [...rows];
  const dir = order === "asc" ? 1 : -1;
  if (sort === "human_up") {
    copy.sort((a, b) => dir * ((a.human_reviews?.up ?? 0) - (b.human_reviews?.up ?? 0)));
  } else if (sort === "human_down") {
    copy.sort((a, b) => dir * ((a.human_reviews?.down ?? 0) - (b.human_reviews?.down ?? 0)));
  } else if (sort === "helpful") {
    copy.sort((a, b) => dir * ((a.feedback?.success ?? 0) - (b.feedback?.success ?? 0)));
  } else if (sort === "inapplicable") {
    copy.sort((a, b) => dir * ((a.feedback?.inapplicable ?? 0) - (b.feedback?.inapplicable ?? 0)));
  } else if (sort === "unrated") {
    copy.sort((a, b) => dir * ((a.feedback?.unrated ?? 0) - (b.feedback?.unrated ?? 0)));
  } else if (sort === "adoptions") {
    copy.sort((a, b) => dir * ((a.usage?.adoptions ?? 0) - (b.usage?.adoptions ?? 0)));
  } else if (sort === "hits") {
    copy.sort((a, b) => dir * ((a.usage?.hits ?? 0) - (b.usage?.hits ?? 0)));
  } else if (sort === "reads") {
    copy.sort((a, b) => dir * ((a.usage?.reads ?? 0) - (b.usage?.reads ?? 0)));
  } else if (sort === "failure") {
    copy.sort((a, b) => dir * ((a.feedback?.failure ?? 0) - (b.feedback?.failure ?? 0)));
  } else if (order === "asc") {
    copy.reverse();
  }
  return copy;
}

function makeVersion(id, title, content) {
  return {
    id,
    version: 1,
    content_sha256: "c".repeat(64),
    creator_job_id: null,
    created_by_type: "human",
    created_by: "maintainer",
    revision_reason: null,
    sources_json: [],
    revoked_at: null,
    revoked_reason: null,
    created_at: NOW,
    usage: { available: true, reads: 3, adoptions: 1 },
    title,
    content,
  };
}

function startServer() {
  if (!existsSync(path.join(WEB_DIST_DIR, "index.html"))) {
    throw new Error(`缺少构建产物 ${WEB_DIST_DIR}，先跑 pnpm --filter @deepsonar/web build`);
  }
  const items = [
    makeItem(PROJECT_B_ID, "item-b-0", 0, "项目B鉴权基线"),
    makeItem(PROJECT_B_ID, "item-b-1", 1, "项目B支付防重放"),
    ...Array.from({ length: 24 }, (_, index) => makeItem(PROJECT_ID, `item-${index}`, index, `条目 ${index}`)),
  ];
  const versionsByItem = new Map(
    items.map((entry) => [
      entry.id,
      [makeVersion(entry.active_version_id, entry.title, `${entry.title} 的正文`)],
    ]),
  );
  // 任务 canvas-browser-1 固定关联 item-0 的初始 v1 版本，后续对当前版本的任何修订都不改写此固定指针。
  const taskLinks = [
    {
      canvas_id: CANVAS_ID,
      project_id: PROJECT_ID,
      item_id: "item-0",
      pinned_version_id: "version-item-0-1",
      relations: ["created", "used"],
      adopted: true,
      linked_at: NOW,
    },
  ];
  const state = { failNextRestore: false, restoreDelayMs: 0, hideCurrent: false, missingPinned: false };
  const humanReviewsByItem = new Map();
  const summarizeHumanReviews = (item) => {
    const mine = humanReviewsByItem.get(item.id) ?? null;
    const baseUp = item.id === "item-5" ? 3 : 0;
    const up = baseUp + (mine?.vote === "up" ? 1 : 0);
    const down = mine?.vote === "down" ? 1 : 0;
    const comment_count = mine?.comment ? 1 : 0;
    return { up, down, comment_count, my_vote: mine?.vote ?? null, my_comment: mine?.comment ?? null };
  };

  const readJsonBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch { resolve({}); }
    });
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname.startsWith("/api/")) {
      const api = pathname.slice("/api".length);
      if (api === "/auth/status") return sendJson(res, 200, { auth_required: false, has_users: true, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 7 });
      if (api === "/auth/me") return sendJson(res, 200, {
        auth_required: false,
        authenticated: true,
        actor: { type: "api_token", name: "browser-tester", role: "operator", scopes: ["projects:read", "projects:write", "tasks:read", "findings:read"] },
        user: { id: "user-browser", username: "browser-tester", display_name: "Browser Tester", role: "operator", status: "active", last_login_at: NOW, created_at: NOW },
      });
      if (api === "/health") return sendJson(res, 200, { ok: true, status: "ok", version: "0.0.0-browser" });
      if (api === "/platform/claims") return sendJson(res, 200, { claims: [], updated_at: NOW });
      if (api === "/platform/updates") return sendJson(res, 200, { status: "current", updated_at: NOW });
      if (api === "/projects") return sendJson(res, 200, PROJECTS);
      const singleProject = /^\/projects\/([^/]+)$/u.exec(api);
      if (singleProject) {
        const found = PROJECTS.find((p) => p.id === singleProject[1]);
        return found ? sendJson(res, 200, found) : sendJson(res, 404, { error: "not found" });
      }
      if (/^\/projects\/[^/]+\/reports$/u.test(api)) {
        return sendJson(res, 200, { project_id: PROJECT_ID, tasks: [] });
      }
      if (/^\/projects\/[^/]+\/findings\/summary$/u.test(api)) {
        return sendJson(res, 200, {
          project_id: PROJECT_ID, total: 0, project_total: 0, list_window: 500, truncated: false,
          profiles: [], severity: [], verify_status: [], disposition: [], canvases: [],
        });
      }
      if (api === "/jobs" || api === "/findings") {
        return sendJson(res, 200, { items: [], after: null, next_cursor: null, has_more: false, watermark: NOW, live: true });
      }
      if (api === `/canvases/${CANVAS_ID}/summary`) {
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID,
          revision: "1",
          floor_revision: "0",
          projection: "L0",
          watermark: NOW,
          live: true,
          canvas: {
            id: CANVAS_ID,
            project_id: PROJECT_ID,
            title: "任务知识回归画布",
            status: "active",
            target_json: { intent: { title: "任务知识回归画布", content: "验证任务视角固定历史版本" } },
            change_revision: "1",
            change_floor_revision: "0",
            active_count: 0,
            execution_active_count: 0,
            pending_count: 0,
            job_count: 1,
            started_at: NOW,
            ended_at: NOW,
            root_status: "succeeded",
            report_status: null,
            created_at: NOW,
          },
          nodes: [],
          edges: [],
          convergence: { hub_paused: false, auto_stopped: false },
        });
      }
      if (api === `/canvases/${CANVAS_ID}/delta`) {
        return sendJson(res, 200, {
          canvas_id: CANVAS_ID, since: "0", upper_revision: "1", floor_revision: "0",
          upsert_nodes: [], delete_node_ids: [], upsert_edges: [], delete_edge_ids: [], upsert_meta: [],
          active_count: 0, execution_active_count: 0, pending_count: 0, job_count: 1,
          started_at: NOW, ended_at: NOW, root_status: "succeeded", report_status: null, projection: "L0_DELTA", live: true,
        });
      }
      if (api === `/canvases/${CANVAS_ID}/messages` || api === `/canvases/${CANVAS_ID}/broadcasts`) {
        return sendJson(res, 200, { canvas_id: CANVAS_ID, items: [], total: 0, truncated: false });
      }
      if (api === `/canvases/${CANVAS_ID}/facts`) {
        return sendJson(res, 200, { items: [], after: null, next_cursor: null, has_more: false, watermark: NOW, live: true });
      }
      if (api === `/canvases/${CANVAS_ID}/facts/summary`) {
        return sendJson(res, 200, { canvas_id: CANVAS_ID, total: 0, verification_status: [], conflict_count: 0, latest_updated_at: NOW });
      }
      if (api === `/canvases/${CANVAS_ID}/convergence`) {
        return sendJson(res, 200, { canvas_id: CANVAS_ID, convergence: { hub_paused: false, auto_stopped: false }, minVerifySeverity: "high", careSeverities: ["critical", "high"] });
      }
      if (api === `/canvases/${CANVAS_ID}/report/availability`) {
        return sendJson(res, 200, {
          available: false,
          reason: "no_confirmed_findings",
          blockers: [],
          blocking_jobs: [],
          blocking_findings: [],
          blocking_effects: [],
          usage_awaiting_verification: [],
          min_verify_severity: "high",
          confirmed_count: 0,
        });
      }
      if (api === `/canvases/${CANVAS_ID}/reports`) {
        return sendJson(res, 200, []);
      }
      if (api === `/canvases/${CANVAS_ID}/report`) {
        return sendJson(res, 404, {
          error: "no report",
          availability: {
            available: false,
            reason: "no_confirmed_findings",
            blockers: [],
            blocking_jobs: [],
            blocking_findings: [],
            blocking_effects: [],
            usage_awaiting_verification: [],
            min_verify_severity: "high",
            confirmed_count: 0,
          },
        });
      }

      // 全局视角目录 GET /knowledge
      if (req.method === "GET" && api === "/knowledge") {
        const projectFilter = (url.searchParams.get("project_id") ?? "").trim();
        const kind = (url.searchParams.get("kind") ?? "").trim();
        const status = (url.searchParams.get("status") ?? "").trim();
        const query = (url.searchParams.get("query") ?? "").trim();
        const sort = (url.searchParams.get("sort") ?? "helpful").trim();
        const order = (url.searchParams.get("order") ?? "desc").trim();
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const filtered = sortKnowledgeList(items.filter((entry) => {
          if (projectFilter && entry.project_id !== projectFilter) return false;
          if (kind && entry.kind !== kind) return false;
          if (status && entry.status !== status) return false;
          const pName = PROJECT_NAMES.get(entry.project_id) ?? entry.project_id;
          const tags = Array.isArray(entry.keywords_json) ? entry.keywords_json : [];
          if (query && !entry.title.includes(query) && !entry.logical_key.includes(query) && !pName.includes(query) && !tags.some((t) => t.includes(query))) return false;
          return true;
        }).map((entry) => ({ ...entry, human_reviews: summarizeHumanReviews(entry), project_name: PROJECT_NAMES.get(entry.project_id) ?? entry.project_id })), sort, order);
        return sendJson(res, 200, {
          items: filtered.slice(offset, offset + limit),
          next_offset: offset + limit < filtered.length ? offset + limit : null,
        });
      }

      // 任务视角目录 GET /canvases/:id/knowledge（固定历史版本不可变）
      const canvasKnowledge = req.method === "GET" ? /^\/canvases\/([^/]+)\/knowledge$/u.exec(api) : null;
      if (canvasKnowledge) {
        const canvasId = decodeURIComponent(canvasKnowledge[1]);
        const kind = (url.searchParams.get("kind") ?? "").trim();
        const query = (url.searchParams.get("query") ?? "").trim();
        const visible = taskLinks
          .filter((link) => link.canvas_id === canvasId)
          .map((link) => {
            const target = items.find((entry) => entry.id === link.item_id);
            if (!target) return null;
            const pinned = (versionsByItem.get(target.id) ?? []).find((v) => v.id === link.pinned_version_id);
            if (!pinned) return null;
            const current = state.hideCurrent ? null : target;
            const title = state.missingPinned ? null : pinned.title;
            return {
              id: target.id,
              project_id: target.project_id,
              project_name: PROJECT_NAMES.get(target.project_id) ?? target.project_id,
              canvas_id: canvasId,
              kind: target.kind,
              logical_key: target.logical_key,
              title,
              pinned_title: title,
              pinned_content_missing: state.missingPinned,
              pinned_summary: state.missingPinned ? null : pinned.content.slice(0, 240),
              pinned_version_id: pinned.id,
              pinned_version: pinned.version,
              pinned_content_sha256: pinned.content_sha256,
              pinned_created_at: pinned.created_at,
              pinned_revoked_at: pinned.revoked_at,
              current_title: current?.title ?? null,
              current_status: current?.status ?? null,
              current_active_version_id: current?.active_version_id ?? null,
              current_version: current?.version ?? null,
              generation: current?.generation ?? null,
              updated_at: current?.updated_at ?? null,
              relations: link.relations,
              adopted: link.adopted,
              linked_at: link.linked_at,
            };
          })
          .filter((row) => row && (!kind || row.kind === kind));
        const matched = visible.filter(row => !query || [row.pinned_title, row.current_title, row.logical_key]
          .some(value => value?.toLowerCase().includes(query.toLowerCase())));
        const incomplete = query && !matched.length && visible.some(row => row.pinned_content_missing);
        return sendJson(res, 200, { items: matched, next_offset: null, ...(incomplete ? { search_incomplete: true } : {}) });
      }

      // 新建、修订、下架、恢复（严格校验 projectId 与 expected_version）
      const createMatch = req.method === "POST" ? /^\/projects\/([^/]+)\/knowledge$/u.exec(api) : null;
      if (createMatch) {
        const projectId = decodeURIComponent(createMatch[1]);
        const body = await readJsonBody(req);
        const id = `item-created-${items.length}`;
        const versionId = `version-${id}-1`;
        const created = {
          id, project_id: projectId, kind: body.kind ?? "memory", logical_key: body.logical_key ?? id,
          title: body.title ?? "新建条目", keywords_json: [], status: "active", active_version_id: versionId,
          version: 1, content_sha256: null, generation: 1, updated_at: NOW, summary: (body.content ?? "").slice(0, 240),
        };
        items.unshift(created);
        versionsByItem.set(id, [makeVersion(versionId, created.title, body.content ?? "")]);
        return sendJson(res, 201, { item_ref: id, version_ref: versionId, version: 1 });
      }
      const reviseMatch = req.method === "POST" ? /^\/projects\/([^/]+)\/knowledge\/([^/]+)\/versions$/u.exec(api) : null;
      if (reviseMatch) {
        const projectId = decodeURIComponent(reviseMatch[1]);
        const itemId = decodeURIComponent(reviseMatch[2]);
        const target = items.find((entry) => entry.id === itemId && entry.project_id === projectId);
        if (!target) return sendJson(res, 404, { error_code: "KNOWLEDGE_ITEM_NOT_FOUND", error: "not found" });
        if (target.status === "retired") return sendJson(res, 409, { error_code: "KNOWLEDGE_ITEM_ARCHIVED", error: "archived" });
        const body = await readJsonBody(req);
        if (Number(body.expected_version) !== Number(target.version)) {
          return sendJson(res, 409, { error_code: "KNOWLEDGE_VERSION_CONFLICT", error: `expected ${target.version}, got ${body.expected_version}` });
        }
        const list = versionsByItem.get(itemId) ?? [];
        const nextVersion = target.version + 1;
        const nextId = `${itemId}-v${nextVersion}`;
        list.unshift({
          ...makeVersion(nextId, body.title ?? target.title, body.content ?? ""),
          version: nextVersion,
          content_sha256: "f".repeat(64),
          created_by: "browser-tester",
          revision_reason: body.reason ?? null,
          usage: { available: true, reads: 0, adoptions: 0 },
        });
        versionsByItem.set(itemId, list);
        target.version = nextVersion;
        target.active_version_id = nextId;
        target.title = body.title ?? target.title;
        target.summary = (body.content ?? "").slice(0, 240);
        return sendJson(res, 201, { item_ref: itemId, version_ref: nextId, version: nextVersion });
      }
      const archiveMatch = req.method === "POST" ? /^\/projects\/([^/]+)\/knowledge\/([^/]+)\/archive$/u.exec(api) : null;
      if (archiveMatch) {
        const projectId = decodeURIComponent(archiveMatch[1]);
        const target = items.find((entry) => entry.id === decodeURIComponent(archiveMatch[2]) && entry.project_id === projectId);
        if (!target) return sendJson(res, 404, { error: "not found" });
        target.status = "retired";
        return sendJson(res, 200, { item_ref: target.id, status: "retired" });
      }
      const restoreMatch = req.method === "POST" ? /^\/projects\/([^/]+)\/knowledge\/([^/]+)\/restore$/u.exec(api) : null;
      if (restoreMatch) {
        const projectId = decodeURIComponent(restoreMatch[1]);
        const target = items.find((entry) => entry.id === decodeURIComponent(restoreMatch[2]) && entry.project_id === projectId);
        if (!target) return sendJson(res, 404, { error: "not found" });
        if (state.restoreDelayMs > 0) await sleep(state.restoreDelayMs);
        if (state.failNextRestore) {
          state.failNextRestore = false;
          return sendJson(res, 503, { error: "模拟恢复服务不可用" });
        }
        target.status = "active";
        return sendJson(res, 200, { item_ref: target.id, status: "active" });
      }
      const humanReviewsListMatch = req.method === "GET" ? /^\/projects\/([^/]+)\/knowledge\/([^/]+)\/human-reviews$/u.exec(api) : null;
      if (humanReviewsListMatch) {
        const projectId = decodeURIComponent(humanReviewsListMatch[1]);
        const itemId = decodeURIComponent(humanReviewsListMatch[2]);
        const target = items.find((entry) => entry.id === itemId && entry.project_id === projectId);
        if (!target) return sendJson(res, 404, { error_code: "KNOWLEDGE_ITEM_NOT_FOUND" });
        const mine = humanReviewsByItem.get(itemId);
        const list = mine ? [mine] : [];
        return sendJson(res, 200, { summary: summarizeHumanReviews(target), items: list, next_offset: null });
      }
      const humanReviewPutMatch = req.method === "PUT" ? /^\/projects\/([^/]+)\/knowledge\/([^/]+)\/human-review$/u.exec(api) : null;
      if (humanReviewPutMatch) {
        const projectId = decodeURIComponent(humanReviewPutMatch[1]);
        const itemId = decodeURIComponent(humanReviewPutMatch[2]);
        const target = items.find((entry) => entry.id === itemId && entry.project_id === projectId);
        if (!target) return sendJson(res, 404, { error_code: "KNOWLEDGE_ITEM_NOT_FOUND" });
        const body = await readJsonBody(req);
        const prev = humanReviewsByItem.get(itemId);
        const comment = body.comment === undefined ? (prev?.comment ?? null) : (typeof body.comment === "string" && body.comment.trim() ? body.comment.trim() : null);
        const saved = {
          id: `hr-${itemId}`,
          actor_name: "browser-tester",
          vote: body.vote === "down" ? "down" : "up",
          comment,
          is_mine: true,
          created_at: prev?.created_at ?? NOW,
          updated_at: NOW,
        };
        humanReviewsByItem.set(itemId, saved);
        target.human_reviews = summarizeHumanReviews(target);
        return sendJson(res, 200, { summary: target.human_reviews, review: saved });
      }
      const humanReviewDelMatch = req.method === "DELETE" ? /^\/projects\/([^/]+)\/knowledge\/([^/]+)\/human-review$/u.exec(api) : null;
      if (humanReviewDelMatch) {
        const projectId = decodeURIComponent(humanReviewDelMatch[1]);
        const itemId = decodeURIComponent(humanReviewDelMatch[2]);
        const target = items.find((entry) => entry.id === itemId && entry.project_id === projectId);
        if (!target) return sendJson(res, 404, { error_code: "KNOWLEDGE_ITEM_NOT_FOUND" });
        const removed = humanReviewsByItem.delete(itemId);
        target.human_reviews = summarizeHumanReviews(target);
        return sendJson(res, 200, { summary: target.human_reviews, removed });
      }

      const knowledge = /^\/projects\/([^/]+)\/knowledge(?:\/([^/]+))?(?:\/versions(?:\/([^/]+))?(?:\/(feedback|grants))?)?$/u.exec(api);
      if (knowledge) {
        const [, rawProjectId, rawItemId, rawVersionId, sub] = knowledge;
        const projectId = decodeURIComponent(rawProjectId);
        const projectItems = items.filter((entry) => entry.project_id === projectId);
        if (!rawItemId) {
          const query = (url.searchParams.get("query") ?? "").trim();
          const kind = (url.searchParams.get("kind") ?? "").trim();
          const status = (url.searchParams.get("status") ?? "").trim();
          const sort = (url.searchParams.get("sort") ?? "helpful").trim();
          const order = (url.searchParams.get("order") ?? "desc").trim();
          const filtered = sortKnowledgeList(projectItems.filter((entry) => {
            if (kind && entry.kind !== kind) return false;
            if (status && entry.status !== status) return false;
            const tags = Array.isArray(entry.keywords_json) ? entry.keywords_json : [];
            if (query && !entry.title.includes(query) && !entry.logical_key.includes(query) && !tags.some((t) => t.includes(query))) return false;
            return true;
          }).map((entry) => ({ ...entry, human_reviews: summarizeHumanReviews(entry) })), sort, order);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const limit = Number(url.searchParams.get("limit") ?? 20);
          return sendJson(res, 200, { items: filtered.slice(offset, offset + limit), next_offset: offset + limit < filtered.length ? offset + limit : null });
        }
        const itemId = decodeURIComponent(rawItemId);
        const found = projectItems.find((entry) => entry.id === itemId);
        if (!found) return sendJson(res, 404, { error: "not found" });
        if (state.hideCurrent && (!rawVersionId || rawVersionId === found.active_version_id)) return sendJson(res, 404, { error: "当前版本不可见" });
        const itemVersions = versionsByItem.get(itemId) ?? [];
        if (rawVersionId) {
          const versionId = decodeURIComponent(rawVersionId);
          if (sub === "feedback") return sendJson(res, 200, { counts: { total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 }, items: [] });
          if (sub === "grants") return sendJson(res, 200, []);
          const v = itemVersions.find((entry) => entry.id === versionId);
          if (!v || (state.missingPinned && v.id === taskLinks[0].pinned_version_id)) return sendJson(res, 404, { error: "历史原文缺失" });
          const { usage: _ignored, content, title, ...detail } = v;
          return sendJson(res, 200, {
            ...detail,
            item: { id: itemId, kind: found.kind, title, logical_key: found.logical_key },
            candidate: { kind: found.kind, content },
          });
        }
        return sendJson(res, 200, {
          ...found,
          human_reviews: summarizeHumanReviews(found),
          retired_reason: found.status === "retired" ? "archived_by_user" : null,
          retirement: found.status === "retired"
            ? { status: "retired", retired_reason: "archived_by_user", grace: null, restorable: true, restore_block_reason: null }
            : null,
          versions: itemVersions.map(({ content: _c, title: _t, ...meta }) => meta),
          versions_next_offset: null,
          proposals: [],
          evaluations: [],
          usages: [],
        });
      }
      return sendJson(res, 200, { items: [], next_offset: null });
    }

    const file = pathname === "/" ? "/index.html" : pathname;
    const candidate = path.join(WEB_DIST_DIR, file);
    const target = candidate.startsWith(WEB_DIST_DIR) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : path.join(WEB_DIST_DIR, "index.html");
    res.writeHead(200, { "content-type": MIME[path.extname(target)] ?? "application/octet-stream" });
    res.end(readFileSync(target));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, items, versionsByItem, state })));
}

const KEY_CODES = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38 };

async function pressKey(cdp, key, { shift = false } = {}) {
  const modifiers = shift ? 8 : 0;
  const base = { key, code: key, windowsVirtualKeyCode: KEY_CODES[key], nativeVirtualKeyCode: KEY_CODES[key], modifiers };
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(180);
}

async function clickText(cdp, text) {
  const rect = await cdp.evaluate(`(() => {
    const el = [...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === ${JSON.stringify(text)});
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  assert.ok(rect, `找不到按钮：${text}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await sleep(400);
}

async function setInputValue(cdp, selector, value) {
  const ok = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  assert.equal(ok, true, `找不到输入控件：${selector}`);
  await sleep(200);
}

async function waitForSelector(cdp, selector, label, maxLoops = 150) {
  const ready = await cdp.evaluate(`(async () => {
    for (let i = 0; i < ${maxLoops}; i += 1) {
      if (document.querySelector(${JSON.stringify(selector)})) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  assert.equal(ready, true, `等待超时：${label} (${selector})`);
}

async function openUrl(cdp, url, width, readySelector, label) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url });
  await waitForSelector(cdp, readySelector, label);
  await sleep(250);
}

async function run() {
  const { server, items, versionsByItem, state } = await startServer();
  const port = server.address().port;
  const browser = await launchBrowser();
  const { cdp } = browser;
  try {
    const projectUrl = `http://127.0.0.1:${port}/projects/${PROJECT_ID}/knowledge`;
    await openUrl(cdp, projectUrl, 1280, "[aria-label='知识目录'] button", "项目知识目录");

    // 场景 1：只用真实键盘事件打开并选择，Enter 应用后焦点回到触发按钮。
    await cdp.evaluate(`(() => { document.querySelector("[aria-label='知识类型']").focus(); })()`);
    await pressKey(cdp, "Enter");
    assert.equal(await cdp.evaluate(`!!document.querySelector("[role='listbox']")`), true, "Enter 必须能打开无搜索下拉");
    await pressKey(cdp, "ArrowDown");
    await pressKey(cdp, "Enter");
    const keyboard = await cdp.evaluate(`(() => {
      const trigger = document.querySelector("[aria-label='知识类型']");
      return { closed: !document.querySelector("[role='listbox']"), focusBack: document.activeElement === trigger, label: trigger.textContent ?? "" };
    })()`);
    assert.equal(keyboard.closed, true, "Enter 后弹层必须关闭");
    assert.equal(keyboard.focusBack, true, "Enter 后焦点必须回到触发按钮");
    assert.match(String(keyboard.label), /记忆|Skill/u, "选中项必须反映到触发按钮");
    console.log("[knowledge-browser] 场景 1 通过：真实按键选择后焦点回到触发按钮");

    // 场景 2：展开后真实按 Tab / Shift+Tab，菜单关闭且焦点按页面顺序移动，隐藏控件要跳过。
    await cdp.evaluate(`(() => {
      const trigger = document.querySelector("[aria-label='知识类型']");
      const mk = (id, setup) => { const d = document.createElement("div"); setup(d); const b = document.createElement("button"); b.id = id; b.textContent = id; d.append(b); return d; };
      trigger.parentElement.after(
        mk("ghost-hidden-region", (d) => { d.hidden = true; }),
        mk("ghost-css-region", (d) => { d.style.display = "none"; }),
        mk("ghost-aria-region", (d) => { d.setAttribute("aria-hidden", "true"); }),
      );
    })()`);
    await pressKey(cdp, "Enter");
    assert.equal(await cdp.evaluate(`!!document.querySelector("[role='listbox']")`), true);
    await pressKey(cdp, "Tab");
    const forward = await cdp.evaluate(`(() => ({
      closed: !document.querySelector("[role='listbox']"),
      label: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? "",
    }))()`);
    assert.equal(forward.closed, true);
    assert.equal(forward.label, "知识状态");
    await cdp.evaluate(`(() => { document.querySelector("[aria-label='知识类型']").focus(); })()`);
    await pressKey(cdp, "Enter");
    await pressKey(cdp, "Tab", { shift: true });
    const backward = await cdp.evaluate(`(() => ({
      closed: !document.querySelector("[role='listbox']"),
      label: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? "",
    }))()`);
    assert.equal(backward.closed, true);
    assert.equal(backward.label, "搜索知识");
    await cdp.evaluate(`(() => {
      for (const id of ["ghost-hidden-region", "ghost-css-region", "ghost-aria-region"]) document.getElementById(id)?.parentElement?.remove();
    })()`);
    console.log("[knowledge-browser] 场景 2 通过：真实 Tab / Shift+Tab 跳过隐藏控件");

    // 场景 3：验证真实滚动容器 [data-knowledge-scroller]（saved > 0），返回目录后滚动与焦点同时恢复。
    await openUrl(cdp, projectUrl, 1280, "[aria-label='知识目录'] button", "项目知识目录（重置筛选）");
    const opened = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const scroller = document.querySelector("[data-knowledge-scroller]");
      const rows = [...document.querySelectorAll("[aria-label='知识目录'] button")].filter((b) => b.querySelector("strong"));
      const target = rows[rows.length - 1];
      const expectedTitle = target.querySelector("strong")?.textContent ?? "";
      target.scrollIntoView({ block: "center" });
      await wait(100);
      const saved = scroller.scrollTop;
      target.click();
      await wait(600);
      return { saved, expectedTitle, heading: document.querySelector("h1")?.textContent ?? "" };
    })()`);
    const saved = Number(opened.saved);
    assert.ok(saved > 0, `真实滚动容器必须产生非零滚动量（saved=${saved}）`);
    assert.equal(String(opened.heading), String(opened.expectedTitle));
    await clickText(cdp, "返回目录");
    const restore = await cdp.evaluate(`(() => {
      const scroller = document.querySelector("[data-knowledge-scroller]");
      const active = document.activeElement;
      return { restored: scroller.scrollTop, focusInCatalog: !!active?.closest?.("[aria-label='知识目录']"), focusText: active?.textContent ?? "" };
    })()`);
    assert.ok(Math.abs(Number(restore.restored) - saved) <= 2, `滚动位置必须恢复（saved=${saved} restored=${restore.restored}）`);
    assert.equal(restore.focusInCatalog, true);
    assert.ok(String(restore.focusText).includes(String(opened.expectedTitle)));
    console.log(`[knowledge-browser] 场景 3 通过：真实滚动容器 saved=${saved} restored=${restore.restored} 与焦点均恢复`);

    // 场景 4：窄屏下弹层不超出视口。
    await openUrl(cdp, projectUrl, 375, "[aria-label='知识目录'] button", "窄屏项目知识目录");
    const narrow = await cdp.evaluate(`(async () => {
      document.querySelector("[aria-label='知识类型']").click();
      await new Promise((r) => setTimeout(r, 250));
      const list = document.querySelector("[role='listbox']");
      if (!list) return { stage: "open" };
      const rect = list.getBoundingClientRect();
      return { stage: "done", left: rect.left, right: rect.right, width: window.innerWidth };
    })()`);
    assert.equal(narrow.stage, "done");
    assert.ok(narrow.left >= 0 && narrow.right <= narrow.width);
    console.log(`[knowledge-browser] 场景 4 通过：弹层 ${narrow.left}-${narrow.right} 在 ${narrow.width}px 视口内`);

    // 场景 5（项目视角）：连续修订 v1→v2→v3（不触发 409）、历史版不可编辑且原文不变、
    // 下架后返回目录 UndoBar 仍存活、失败重试、以及页面重载后 retired 显示「恢复生效」。
    await openUrl(cdp, projectUrl, 1280, "[aria-label='知识目录'] button", "项目知识维护视图");
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[aria-label='知识目录'] button")].find((b) => (b.textContent || "").includes("条目 0"))?.click();
    })()`);
    await sleep(450);
    await clickText(cdp, "编辑正文（基于 v1）");
    await setInputValue(cdp, "[aria-label='编辑正文']", "浏览器修订后的 v2 正文");
    await clickText(cdp, "保存为新版本（v2）");
    await sleep(450);
    assert.equal(items.find((entry) => entry.id === "item-0")?.version, 2, "服务端必须生成 v2");

    // 第二次连续编辑必须自动推进到基于 v2（无 409 冲突）。
    await clickText(cdp, "编辑正文（基于 v2）");
    await setInputValue(cdp, "[aria-label='编辑正文']", "浏览器连续修订后的 v3 正文");
    await clickText(cdp, "保存为新版本（v3）");
    await sleep(450);
    assert.equal(items.find((entry) => entry.id === "item-0")?.version, 3, "连续二次修订必须推进到 v3");
    assert.equal(versionsByItem.get("item-0")?.find((v) => v.version === 1)?.content, "条目 0 的正文", "历史 v1 正文绝不能被改写");

    // 切换到历史 v1：不得暴露基于 v1 的编辑按钮，且能通过「切到当前版本」回到 v3。
    await clickText(cdp, "v1 · 人工维护 maintainer");
    await sleep(300);
    const v1State = await cdp.evaluate(`(() => ({
      hasOldEdit: [...document.querySelectorAll("button")].some((b) => (b.textContent || "").includes("编辑正文（基于 v1）")),
      body: document.body.textContent ?? "",
    }))()`);
    assert.equal(v1State.hasOldEdit, false, "历史非生效版本不得暴露编辑入口");
    assert.match(String(v1State.body), /正在查看历史版本 v1/u);
    assert.match(String(v1State.body), /条目 0 的正文/u);
    await clickText(cdp, "切到当前版本");
    await sleep(300);

    // 下架 → 返回目录后浮条依然存活 → 慢失败 → 重试恢复 active。
    await clickText(cdp, "下架知识");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired");
    await clickText(cdp, "返回目录");
    assert.equal(await cdp.evaluate(`Boolean(document.querySelector(".ds-undo-pill"))`), true, "点击返回目录后 UndoBar 必须继续存活");
    state.failNextRestore = true;
    state.restoreDelayMs = 250;
    await cdp.evaluate(`(() => { document.querySelector(".ds-undo-pill .ds-undo-btn")?.click(); })()`);
    await sleep(60);
    const pendingSnap = await cdp.evaluate(`(() => ({
      status: document.querySelector(".ds-undo-pill")?.getAttribute("data-undo-status") ?? "",
      text: document.querySelector(".ds-undo-pill")?.textContent ?? "",
    }))()`);
    assert.equal(pendingSnap.status, "pending");
    assert.doesNotMatch(String(pendingSnap.text), /已撤销|已恢复上次状态/u);
    await sleep(450);
    const errorSnap = await cdp.evaluate(`(() => ({
      status: document.querySelector(".ds-undo-pill")?.getAttribute("data-undo-status") ?? "",
      text: document.querySelector(".ds-undo-pill")?.textContent ?? "",
    }))()`);
    assert.equal(errorSnap.status, "error");
    assert.match(String(errorSnap.text), /撤销失败/u);
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired");
    state.restoreDelayMs = 0;
    await cdp.evaluate(`(() => { document.querySelector(".ds-undo-pill .ds-undo-btn")?.click(); })()`);
    await sleep(450);
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "active");

    // 再次下架并直接刷新页面（清空内存回执）：retired 条目必须显示「恢复生效」而不是「下架知识」。
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[aria-label='知识目录'] button")].find((b) => (b.textContent || "").includes("条目 0"))?.click();
    })()`);
    await sleep(450);
    await clickText(cdp, "下架知识");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired");
    await openUrl(cdp, `${projectUrl}?item=item-0`, 1280, "[aria-label='知识详情'] h1", "重载后的已下架条目详情");
    const retiredAfterReload = await cdp.evaluate(`(() => {
      const labels = [...document.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim());
      return { hasArchive: labels.includes("下架知识"), hasRestore: labels.includes("恢复生效") };
    })()`);
    assert.equal(retiredAfterReload.hasArchive, false, "重载后的 retired 条目不得再显示下架知识");
    assert.equal(retiredAfterReload.hasRestore, true, "重载后的 retired 条目必须显示恢复生效");
    await clickText(cdp, "恢复生效");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "active", "重载后点击恢复生效必须恢复服务端状态");
    console.log("[knowledge-browser] 场景 5 通过：项目视角连续修订、历史版只读、跨返回目录 UndoBar 与重载恢复均通过");

    // 场景 6（任务视角 /projects/:id/tasks/:canvasId?tab=report）：
    // 验证任务视角固定展示 v1、就地编辑当前版本（v3→v4）不改写任务固定 v1、就地新建自动归属本项目、下架/撤销与筛选焦点恢复。
    const taskReportUrl = `http://127.0.0.1:${port}/projects/${PROJECT_ID}/tasks/${CANVAS_ID}?tab=report`;
    await openUrl(cdp, taskReportUrl, 1280, "[aria-label='本任务关联知识'] button", "任务报告页关联知识分区");
    await setInputValue(cdp, "[aria-label='筛选任务知识']", "条目 0");
    await sleep(300);
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[aria-label='本任务关联知识'] button")].find((b) => (b.textContent || "").includes("任务固定 v1"))?.click();
    })()`);
    await waitForSelector(cdp, "[data-task-pinned-content]", "任务固定历史版本内容");
    await waitForSelector(cdp, "[data-task-current-content]", "独立加载的当前版本内容");
    const taskBefore = await cdp.evaluate(`(() => ({
      pinned: document.querySelector("[data-task-pinned-content]")?.textContent ?? "",
      current: document.querySelector("[data-task-current-content]")?.textContent ?? "",
    }))()`);
    assert.equal(taskBefore.pinned.trim(), "条目 0 的正文", "任务视角必须锁定展示历史 v1 正文");
    assert.equal(taskBefore.current.trim(), "浏览器连续修订后的 v3 正文", "任务视角同时显示当前最新 v3 正文");

    await clickText(cdp, "编辑当前版本（基于 v3）");
    await setInputValue(cdp, "[aria-label='编辑当前标题']", "新版项目指南");
    await setInputValue(cdp, "[aria-label='编辑当前正文']", "任务视角就地修订的 v4 正文");
    await clickText(cdp, "保存为新版本（v4）");
    await sleep(500);
    assert.equal(items.find((entry) => entry.id === "item-0")?.version, 4, "任务视角修订必须将服务端推进到 v4");
    await waitForSelector(cdp, "[data-task-pinned-content]", "修订后重新核实固定历史版本");
    await waitForSelector(cdp, "[data-task-current-content]", "修订后重新核实当前版本");
    const taskAfter = await cdp.evaluate(`(() => ({
      pinned: document.querySelector("[data-task-pinned-content]")?.textContent ?? "",
      current: document.querySelector("[data-task-current-content]")?.textContent ?? "",
    }))()`);
    assert.equal(taskAfter.pinned.trim(), "条目 0 的正文", "任务视角修订当前版本绝不能改写任务固定历史 v1 正文");
    assert.equal(taskAfter.current.trim(), "任务视角就地修订的 v4 正文");

    // 任务视角就地新建（自动归属当前项目，无需选择项目）。
    await clickText(cdp, "新建知识");
    await setInputValue(cdp, "[aria-label='任务知识标题']", "任务页新建知识");
    await setInputValue(cdp, "[aria-label='任务知识正文']", "自动绑定当前任务项目的正文");
    await clickText(cdp, "提交新建");
    await sleep(400);
    assert.ok(items.some((entry) => entry.project_id === PROJECT_ID && entry.title === "任务页新建知识"), "任务视角新建必须自动落入当前项目");

    // 任务视角下架 → UndoBar 撤销失败 → 重试恢复 active → 收起详情保留筛选与焦点。
    await clickText(cdp, "下架知识");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired");
    state.failNextRestore = true;
    await cdp.evaluate(`(() => { document.querySelector(".ds-undo-pill .ds-undo-btn")?.click(); })()`);
    await sleep(400);
    assert.equal(await cdp.evaluate(`document.querySelector(".ds-undo-pill")?.getAttribute("data-undo-status")`), "error");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired");
    await cdp.evaluate(`(() => { document.querySelector(".ds-undo-pill .ds-undo-btn")?.click(); })()`);
    await sleep(400);
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "active");
    await clickText(cdp, "收起详情");
    const taskReturn = await cdp.evaluate(`(() => ({
      filter: document.querySelector("[aria-label='筛选任务知识']")?.value ?? "",
      focused: document.activeElement?.textContent ?? "",
    }))()`);
    assert.equal(taskReturn.filter, "条目 0", "收起任务知识详情必须保留筛选词");
    assert.ok(String(taskReturn.focused).includes("条目 0"), "收起任务知识详情必须恢复条目焦点");
    assert.equal(items.find((entry) => entry.id === "item-0")?.title, "新版项目指南");
    const section = "[aria-label='本任务关联知识']";
    const search = "[aria-label='筛选任务知识']";
    const row = `${section} button strong`;
    // 目录声明两版可读，打开详情时才失去其中一版。
    state.hideCurrent = true;
    await cdp.evaluate(`document.querySelector("${row}").closest('button').click()`);
    await waitForSelector(cdp, "[data-task-pinned-content]", "当前详情失效不影响已授权历史正文");
    await waitForSelector(cdp, `${section} [role='alert']`, "当前详情错误");
    assert.doesNotMatch(await cdp.evaluate(`document.querySelector("${section}").textContent`), /新版项目指南|当前 v4/u);
    await clickText(cdp, "收起详情");
    state.hideCurrent = false;
    await clickText(cdp, "刷新知识");
    state.missingPinned = true;
    await cdp.evaluate(`document.querySelector("${row}").closest('button').click()`);
    await waitForSelector(cdp, "[data-task-current-content]", "历史原文失效不影响当前正文");
    await waitForSelector(cdp, `${section} [role='alert']`, "历史原文错误");
    assert.doesNotMatch(await cdp.evaluate(`document.querySelector("${section}").textContent`), /条目 0 的正文/u);
    state.missingPinned = false;
    state.hideCurrent = true;
    await cdp.send("Emulation.setEmulatedMedia", { features: [
      { name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" },
    ] });
    await openUrl(cdp, taskReportUrl, 375, row, "受限新版下的历史知识");
    await setInputValue(cdp, search, "新版项目指南");
    await waitForSelector(cdp, `${section} > p.ds-surface`, "受限标题没有匹配结果");
    assert.doesNotMatch(await cdp.evaluate(`document.querySelector("${section}").textContent`), /部分历史原文不可读/u);
    await setInputValue(cdp, search, "条目 0");
    await waitForSelector(cdp, row, "按改名前的固定标题检索");
    await cdp.evaluate(`document.querySelector("${row}").closest('button').click()`);
    await waitForSelector(cdp, "[data-task-pinned-content]", "当前版本受限仍能读取固定正文");
    const history = await cdp.evaluate(`document.querySelector("${section}").textContent`);
    assert.match(history, /条目 0 的正文/u);
    assert.doesNotMatch(history, /新版项目指南|当前 v4|编辑当前版本|任务视角就地修订的 v4 正文/u);
    await clickText(cdp, "收起详情");

    state.hideCurrent = false;
    state.missingPinned = true;
    await setInputValue(cdp, search, "条目");
    await waitForSelector(cdp, `${section} > p.ds-surface`, "原文缺失时不匹配历史标题");
    assert.match(await cdp.evaluate(`document.querySelector("${section}").textContent`), /部分历史原文不可读/u);
    await setInputValue(cdp, search, "新版项目指南");
    await waitForSelector(cdp, row, "当前标题仍可查询");
    await cdp.evaluate(`document.querySelector("${row}").closest('button').click()`);
    await waitForSelector(cdp, "[data-task-current-content]", "固定原文缺失仍可查看授权的当前版本");
    const missing = await cdp.evaluate(`({
      title: document.querySelector("${row}").textContent,
      detail: document.querySelector("[aria-label='任务知识详情']").textContent,
      dark: document.documentElement.dataset.colorScheme,
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
      overflow: document.querySelector("${row}").scrollWidth > document.querySelector("${row}").clientWidth
        || document.querySelector("${section}").scrollWidth > document.querySelector("${section}").clientWidth,
    })`);
    assert.match(missing.title, /历史原文缺失或不可读/u);
    assert.doesNotMatch(missing.title, /新版项目指南/u);
    assert.match(missing.detail, /固定版本（v1）：历史原文缺失或不可读/u);
    assert.doesNotMatch(missing.detail, /条目 0 的正文/u);
    assert.equal(missing.dark, "dark");
    assert.equal(missing.reduced, true);
    assert.equal(missing.overflow, false, "窄屏长逻辑键与任务知识区不应横向溢出");
    state.missingPinned = false;
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });
    console.log("[knowledge-browser] 场景 6 通过：固定标题检索、当前版本受限、历史原文缺失、就地修订/新建/撤销与筛选焦点恢复");

    // 场景 7（全局视角 /knowledge）：
    // 跨项目列表（项目 A + 项目 B）、真实滚动恢复（saved > 0）、项目筛选保留、选归属项目就地新建、修订与跨返回目录 UndoBar。
    const globalUrl = `http://127.0.0.1:${port}/knowledge`;
    await openUrl(cdp, globalUrl, 1280, "[aria-label='全局知识目录'] button", "全局跨项目知识目录");
    const globalProjectsSeen = await cdp.evaluate(`document.querySelector("[aria-label='全局知识目录']")?.textContent ?? ""`);
    assert.ok(globalProjectsSeen.includes("项目 A") && globalProjectsSeen.includes("项目 B"), "全局视角必须同时展示多个授权项目");

    // 全局视角真实滚动恢复（saved > 0）。
    const globalOpened = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const scroller = document.querySelector("[data-knowledge-scroller]");
      const rows = [...document.querySelectorAll("[aria-label='全局知识目录'] button")].filter((b) => b.querySelector("strong"));
      const target = rows[rows.length - 1];
      const expectedTitle = target.querySelector("strong")?.textContent ?? "";
      target.scrollIntoView({ block: "center" });
      await wait(100);
      const saved = scroller.scrollTop;
      target.click();
      await wait(500);
      return { saved, expectedTitle };
    })()`);
    assert.ok(Number(globalOpened.saved) > 0, `全局视角滚动量必须 > 0（saved=${globalOpened.saved}）`);
    await clickText(cdp, "返回目录");
    const globalRestore = await cdp.evaluate(`(() => ({
      restored: document.querySelector("[data-knowledge-scroller]")?.scrollTop ?? 0,
      focusText: document.activeElement?.textContent ?? "",
    }))()`);
    assert.ok(Math.abs(Number(globalRestore.restored) - Number(globalOpened.saved)) <= 2, "全局视角返回目录必须恢复滚动位置");
    assert.ok(String(globalRestore.focusText).includes(String(globalOpened.expectedTitle)), "全局视角返回目录必须恢复焦点");

    // 全局视角按关键字筛选项目 B → 打开 → 修订 → 下架 → 返回目录 UndoBar 恢复且保留搜索词。
    await setInputValue(cdp, "[aria-label='搜索全局知识']", "项目B鉴权");
    await sleep(400);
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[aria-label='全局知识目录'] button")].find((b) => (b.textContent || "").includes("项目B鉴权基线"))?.click();
    })()`);
    await sleep(450);
    await clickText(cdp, "编辑正文（基于 v1）");
    await setInputValue(cdp, "[aria-label='编辑正文']", "全局视角修订后的项目 B 正文");
    await clickText(cdp, "保存为新版本（v2）");
    await sleep(450);
    assert.equal(items.find((entry) => entry.id === "item-b-0")?.version, 2, "全局视角修订必须写入项目 B 服务端 v2");
    await clickText(cdp, "下架知识");
    assert.equal(items.find((entry) => entry.id === "item-b-0")?.status, "retired");
    await clickText(cdp, "返回目录");
    assert.equal(await cdp.evaluate(`document.querySelector("[aria-label='搜索全局知识']")?.value`), "项目B鉴权", "全局视角返回目录必须保留搜索词");
    assert.equal(await cdp.evaluate(`Boolean(document.querySelector(".ds-undo-pill"))`), true, "全局视角返回目录后 UndoBar 必须存活");
    await cdp.evaluate(`(() => { document.querySelector(".ds-undo-pill .ds-undo-btn")?.click(); })()`);
    await sleep(450);
    assert.equal(items.find((entry) => entry.id === "item-b-0")?.status, "active", "全局视角 UndoBar 必须恢复项目 B 服务端状态");

    // 全局视角清空搜索后通过「归属项目」SearchableSelect 在项目 B 新建知识。
    await setInputValue(cdp, "[aria-label='搜索全局知识']", "");
    await sleep(300);
    await clickText(cdp, "新建知识");
    await cdp.evaluate(`(() => { document.querySelector("[aria-label='归属项目']")?.click(); })()`);
    await sleep(250);
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[role='listbox'] [role='option'], [role='listbox'] button")].find((el) => (el.textContent || "").includes("项目 B"))?.click();
    })()`);
    await sleep(250);
    await setInputValue(cdp, "[aria-label='知识标题']", "全局视角新建项目B知识");
    await setInputValue(cdp, "[aria-label='知识正文']", "跨项目视角新建并写入项目 B 的正文");
    await clickText(cdp, "提交新建");
    await sleep(500);
    assert.ok(items.some((entry) => entry.project_id === PROJECT_B_ID && entry.title === "全局视角新建项目B知识"), "全局视角新建必须按所选归属项目写入项目 B");
    console.log("[knowledge-browser] 场景 7 通过：全局视角跨项目检索、滚动焦点恢复、就地新建/修订/撤销全部通过");

    // 场景 8：项目视角默认按「Agent 有用 · 降序」置顶条目 5，切换「更新时间」置顶最新创建的「任务页新建知识」，再切换「人工点赞」升/降序并在详情页完成人工点赞、写评语与撤回。
    await openUrl(cdp, projectUrl, 1280, "[aria-label='知识目录'] button", "项目知识排序与人工点赞视图");
    const defaultSortSnap = await cdp.evaluate(`(() => ({
      firstTitle: document.querySelector("[aria-label='知识目录'] button strong")?.textContent ?? "",
      pillText: document.querySelector(".kb-sort-pill-btn")?.textContent ?? "",
      search: window.location.search,
    }))()`);
    assert.equal(defaultSortSnap.firstTitle, "条目 5", "默认按 Agent 有用降序后条目 5 必须排在目录首位");
    assert.match(String(defaultSortSnap.pillText), /按Agent 有用 · 降序/u, "默认排序 pill 必须显示「按Agent 有用 · 降序」");
    assert.doesNotMatch(String(defaultSortSnap.search), /sort=/u, "默认排序不得向 URL 写入 sort 参数");

    await cdp.evaluate(`(() => { document.querySelector("[aria-label='排序方式']")?.click(); })()`);
    await sleep(250);
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[role='listbox'] [role='option']")].find((el) => (el.textContent || "").includes("更新时间"))?.click();
    })()`);
    await sleep(400);
    const updatedSortSnap = await cdp.evaluate(`(() => ({
      firstTitle: document.querySelector("[aria-label='知识目录'] button strong")?.textContent ?? "",
      search: window.location.search,
    }))()`);
    assert.equal(updatedSortSnap.firstTitle, "任务页新建知识", "切换更新时间后最新创建的条目必须排在首位");
    assert.match(String(updatedSortSnap.search), /sort=updated/u, "显式切换更新时间必须持久化 sort=updated");

    await cdp.evaluate(`(() => { document.querySelector("[aria-label='排序方式']")?.click(); })()`);
    await sleep(250);
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[role='listbox'] [role='option']")].find((el) => (el.textContent || "").includes("人工点赞"))?.click();
    })()`);
    await sleep(400);
    const sortDescSnap = await cdp.evaluate(`(() => ({
      firstTitle: document.querySelector("[aria-label='知识目录'] button strong")?.textContent ?? "",
      search: window.location.search,
    }))()`);
    assert.equal(sortDescSnap.firstTitle, "条目 5", "按人工点赞降序后高赞条目必须排在目录首位");
    assert.match(String(sortDescSnap.search), /sort=human_up/u, "排序方式必须持久化到 URL 查询参数");

    await cdp.evaluate(`(() => { document.querySelector("[aria-label='切换排序方向']")?.click(); })()`);
    await sleep(400);
    const sortAscSnap = await cdp.evaluate(`(() => ({
      firstTitle: document.querySelector("[aria-label='知识目录'] button strong")?.textContent ?? "",
      search: window.location.search,
    }))()`);
    assert.notEqual(sortAscSnap.firstTitle, "条目 5", "切换升序后低赞条目必须排到首位");
    assert.match(String(sortAscSnap.search), /order=asc/u, "升序方向必须持久化到 URL 查询参数");

    // 切回降序并打开条目 5，提交人工点赞 + 评语，再撤回。
    await cdp.evaluate(`(() => { document.querySelector("[aria-label='切换排序方向']")?.click(); })()`);
    await sleep(400);
    await cdp.evaluate(`(() => {
      [...document.querySelectorAll("[aria-label='知识目录'] button")].find((b) => (b.textContent || "").includes("条目 5"))?.click();
    })()`);
    await sleep(450);
    await cdp.evaluate(`(() => { document.querySelector("button[aria-label^='人工点赞']")?.click(); })()`);
    await sleep(350);
    assert.equal(items.find((entry) => entry.id === "item-5")?.human_reviews?.up, 4, "点击人工点赞后服务端赞数必须 +1");
    await clickText(cdp, "写评语");
    await setInputValue(cdp, "[aria-label='人工评语']", "浏览器回归验证的人工评语");
    await clickText(cdp, "保存评价");
    await sleep(350);
    assert.equal(items.find((entry) => entry.id === "item-5")?.human_reviews?.my_comment, "浏览器回归验证的人工评语");
    await clickText(cdp, "撤回评价");
    await sleep(350);
    assert.equal(items.find((entry) => entry.id === "item-5")?.human_reviews?.up, 3, "撤回评价后服务端赞数必须恢复");
    console.log("[knowledge-browser] 场景 8 通过：多条件升降序切换、人工点赞/评语/撤回与 URL 持久化均通过");

    console.log("[knowledge-browser] 全部三视角场景通过");
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

export { run, startServer, PROJECT_ID, PROJECT_B_ID, CANVAS_ID };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error) => {
    console.error("[knowledge-browser] FAILED:", error);
    process.exit(1);
  });
}

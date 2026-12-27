# -*- coding: utf-8 -*-
"""Phase② 角色注册表 API 验证（自举项目，可 CI）。"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get("DEEPSONAR_BASE", "http://127.0.0.1:3100").rstrip("/")


def expected_hub_enabled() -> bool:
    value = os.environ.get("DEEPSONAR_EXPECT_HUB_ENABLED", "true")
    if value == "true":
        return True
    if value == "false":
        return False
    raise ValueError(
        "DEEPSONAR_EXPECT_HUB_ENABLED 必须为 true 或 false，"
        f"实际为 {value!r}"
    )


def has_job_scoped_http_api_contract(prompt: str) -> bool:
    """要求内置提示包含 API-only 控制契约（短指针 / 显式 / 遗留长文案均可）。"""
    lowered = prompt.lower()
    if any(
        marker in lowered
        for marker in (
            "schema_validated",
            "pending_scheduler_validation",
            "accepted event",
        )
    ):
        return False

    # #650 去重后：角色种子只保留指向动态系统工具段 / deepsonar-control Skill 的短指针
    short_pointer = "deepsonar-control" in lowered and (
        "本角色指令不重复" in lowered or "动态系统工具与结果契约" in lowered
    )
    # 显式：deepsonar-control + Control API / Job-scoped API 表述
    explicit = "deepsonar-control" in lowered and (
        "control api" in lowered
        or "job-scoped api" in lowered
        or "job-scoped control" in lowered
    )
    # Business RoleConfig prompts must point at the dynamic contract without
    # embedding the platform-owned control Skill itself.
    dynamic_pointer = (
        "job-scoped api operation" in lowered
        and "动态系统工具与结果契约" in prompt
        and "普通文本不算提交" in prompt
    )
    # 遗留长文案（去重前种子仍可通过）
    legacy = (
        ("job-scoped control api" in lowered or "job-scoped http api" in lowered)
        and ("http 工具" in lowered or "http tool" in lowered)
        and "agent" in lowered
        and "accepted" in lowered
        and "禁止调用同名 mcp" in lowered
        and "api 失败后回退" in lowered
    )
    return short_pointer or explicit or dynamic_pointer or legacy


def req(method: str, path: str, body=None, expect: int | None = 200):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"content-type": "application/json"} if data is not None else {}
    r = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            code, payload = resp.status, json.loads(resp.read().decode("utf-8") or "null")
    except urllib.error.HTTPError as e:
        code = e.code
        try:
            payload = json.loads(e.read().decode("utf-8") or "{}")
        except Exception:
            payload = {}
    if expect is None:
        return code, payload
    if code != expect:
        raise AssertionError(f"{method} {path} -> {code}（期望 {expect}）: {payload}")
    return payload


def main() -> None:
    tag = uuid.uuid4().hex[:6]
    project = req("POST", "/projects", {"name": f"roles-ci-{tag}", "description": "roles api smoke"}, 201)
    pid = project["id"]
    print("project:", pid)

    # 1. 全局角色表：6 个 Hub 工作角色 + 3 个系统角色 + 1 个中枢
    roles = req("GET", "/agent-roles")
    print("agent-roles:", [(r["name"], r["builtin"]) for r in roles])
    taxonomy = {r["name"]: r["kind"] for r in roles if r["builtin"]}
    assert taxonomy == {
        "explore": "role",
        "analyze": "role",
        "review": "role",
        "test": "role",
        "code": "role",
        "audit": "role",
        "verify": "system",
        "report": "system",
        "goal_dispatcher": "system",
        "hub_reason": "hub",
    }, taxonomy

    global_configs = req("GET", "/role-configs/global")
    assert {c["role_name"] for c in global_configs} == set(taxonomy), global_configs
    assert all(c.get("instructions_mode") == "append" for c in global_configs), global_configs
    assert all(c.get("instructions_markdown") is None for c in global_configs), global_configs
    assert all(c.get("has_builtin_update") is False for c in global_configs), global_configs
    assert all(len((c.get("builtin_instructions_markdown") or "").strip()) >= 200 for c in global_configs), global_configs
    assert all(c.get("effective_instructions_markdown") == c.get("builtin_instructions_markdown") for c in global_configs), global_configs
    assert all("### 长期职责" in (c.get("effective_instructions_markdown") or "") for c in global_configs), global_configs
    assert all("### 平台工具使用" in (c.get("effective_instructions_markdown") or "") for c in global_configs), global_configs
    assert all("emit_progress" in (c.get("effective_instructions_markdown") or "") for c in global_configs), global_configs
    assert all("mark_job_done" in (c.get("effective_instructions_markdown") or "") for c in global_configs), global_configs
    assert all("request_human" in by_prompt for by_prompt in [
        (c.get("effective_instructions_markdown") or "")
        for c in global_configs
        if c.get("role_name") not in {"verify", "report", "goal_dispatcher"}
    ]), global_configs
    assert all(
        has_job_scoped_http_api_contract(c.get("effective_instructions_markdown") or "")
        for c in global_configs
    ), "每个全局 RoleConfig 都必须说明 Job-scoped HTTP API-only 控制契约（短指针 deepsonar-control Skill / 显式 Control API / 或遗留长文案均可）"
    assert all(c.get("platform_tools_json") == {} for c in global_configs), global_configs
    by_role = {c["role_name"]: c.get("effective_instructions_markdown") or "" for c in global_configs}
    for role in ("explore", "analyze", "review", "test", "code"):
        assert "emit_fact" in by_role[role], role
    assert "emit_finding" in by_role["audit"]
    assert "list_available_roles" in by_role["hub_reason"]
    assert "submit_hub_decision" in by_role["hub_reason"]
    assert "confirmed" in by_role["verify"] and "rework" in by_role["verify"]
    assert "不使用 `request_human`" in by_role["verify"]
    assert "不使用 `request_human`" in by_role["report"]
    assert any(marker in by_role["verify"] for marker in ("唯一权威", "唯一决定")), "verify 缺少 Scheduler 唯一裁决语义"
    assert "唯一权威" in by_role["report"], "report 缺少冻结输入唯一权威语义"
    assert "audit/explore" in by_role["hub_reason"] and "不得" in by_role["hub_reason"]
    hub_cfg = next(c for c in global_configs if c["role_name"] == "hub_reason")
    # 平台工具 list 对每个 Agent 全量可选；仅 mark_job_done 为终态必需、不可关闭。
    # 用不完整 body 探测校验即可，避免声明式 PUT 误清凭据/指令。
    code, _ = req(
        "PUT",
        f"/role-configs/global/{hub_cfg['role_id']}",
        {"platform_tools": {"mark_job_done": False}},
        expect=None,
    )
    assert code == 400, f"关闭 mark_job_done 应被拒，得到 {code}"

    # 数据库基线内置官方编排目录与默认自动更新的 DeepSonar-Skills 业务源。
    sources = req("GET", "/skill-sources")
    official = next(s for s in sources if s["id"] == "f150e774-d237-57e4-847c-4800722f88ee")
    assert official["name"] == "DeepSonar-Builtin"
    assert official["repo_url"] == "https://github.com/SummerSec/DeepSonar.git"
    assert official["branch"] == "main"
    assert official["trust_status"] == "trusted" and official["enabled"] is True
    skills_repo = next(s for s in sources if s["id"] == "f250e774-d237-57e4-847c-4800722f88ee")
    assert skills_repo["name"] == "DeepSonar-Skills"
    assert skills_repo["repo_url"] == "https://github.com/SummerSec/DeepSonar-Skills.git"
    assert skills_repo["branch"] == "main"
    assert skills_repo["trust_status"] == "trusted" and skills_repo["enabled"] is True
    assert skills_repo["auto_update"] == "on" and skills_repo["effective_auto_update"] is True
    global_settings = req("GET", "/global-settings")
    expected_hub = expected_hub_enabled()
    original_hub = global_settings["effective_rules"]["hubEnabled"]
    if original_hub is not expected_hub:
        global_settings = req("PATCH", "/global-settings", {"rules": {"hubEnabled": expected_hub}})
    actual_hub = global_settings["effective_rules"]["hubEnabled"]
    assert actual_hub is expected_hub, (
        "effective_rules.hubEnabled 期望 "
        f"{expected_hub!r}，实际为 {actual_hub!r}"
    )
    actual_egress = global_settings["effective_rules"]["allowEgress"]
    assert actual_egress is True, (
        "effective_rules.allowEgress 期望 True，"
        f"实际为 {actual_egress!r}"
    )

    # 2. 项目视角：平台工作角色默认全部可用（#674：无项目 roles.enabled 门闸）
    proles = req("GET", f"/projects/{pid}/roles")
    print("默认启用:", [(r["name"], r["enabled"], r["default_enabled"]) for r in proles])
    builtin_work = {"explore", "analyze", "review", "test", "code", "audit"}
    by_name = {r["name"]: r for r in proles}
    assert builtin_work.issubset(by_name.keys()), by_name.keys()
    assert all(by_name[n]["enabled"] and by_name[n]["default_enabled"] for n in builtin_work), by_name

    # 3. 遗留 roles.enabled 写入不再改变可用性（可忽略或无效果）
    req("PATCH", f"/projects/{pid}/settings", {"roles": {"enabled": ["explore", "analyze"]}})
    proles = req("GET", f"/projects/{pid}/roles")
    enabled = {r["name"] for r in proles if r["enabled"]}
    assert builtin_work.issubset(enabled), enabled
    print("遗留启停写入后仍全部可用:", sorted(enabled & builtin_work))

    # 4. 新建自定义角色（全局注册表；创建后即对项目默认可用）
    code, custom = req(
        "POST",
        "/agent-roles",
        {
            "name": f"threat_model_{tag}",
            "title": "威胁建模",
            "description": "对攻击面做威胁建模，产出威胁清单事实",
        },
        expect=None,
    )
    assert code in (200, 201), code
    print("新建角色:", custom["name"], custom["builtin"])

    # 5. 自定义角色无需项目启停，列表中直接可用
    proles = req("GET", f"/projects/{pid}/roles")
    enabled = {r["name"] for r in proles if r["enabled"]}
    assert custom["name"] in enabled and "explore" in enabled, enabled
    print("含自定义:", [(r["name"], r["enabled"]) for r in proles if r["enabled"]])

    # 6. 项目 RoleConfig 仅保存角色职责；CLI/model 由项目 Agent 偏好配置
    config_body = {
        "env_keys": [],
        "env_vars": {},
        "modules": [],
        "skills": [],
        "commands": [],
        "mcps": [],
        "subagents": [],
        "platform_tools": {
            "emit_progress": False,
            "emit_fact": True,
            "mark_job_done": True,
            "request_human": False,
        },
        "instructions_markdown": "输出必须包含威胁与证据的对应关系。",
        "runtime_image_key": None,
        "config_files": [],
    }
    cfg = req(
        "PUT",
        f"/projects/{pid}/role-configs/{custom['id']}",
        config_body,
    )
    assert cfg["role_id"] == custom["id"]
    assert "agent_cli" not in cfg and "model" not in cfg
    for identity in ({"agent_cli": "pi"}, {"agent_cli": None}, {"model": "fixture-model"}, {"model": None}):
        req("PUT", f"/projects/{pid}/role-configs/{custom['id']}", {**config_body, **identity}, 400)
    assert cfg["platform_tools_json"] == config_body["platform_tools"]
    project_configs = req("GET", f"/projects/{pid}/role-configs")
    custom_entry = next(c for c in project_configs if c["role_id"] == custom["id"])
    assert custom_entry["project_config"]["platform_tools_json"] == config_body["platform_tools"]
    invalid_body = {**config_body, "platform_tools": {**config_body["platform_tools"], "mark_job_done": False}}
    code, _ = req("PUT", f"/projects/{pid}/role-configs/{custom['id']}", invalid_body, expect=None)
    assert code == 400, f"关闭终态工具应被拒，得到 {code}"
    print("RoleConfig 平台工具开关已保存，终态工具不可关闭:", code)

    # 7. 系统角色可修改职责但不可删除；kind=role 的角色（包括内置模板）走统一可删除策略
    verify = next(r for r in roles if r["name"] == "verify")
    original_verify_description = verify["description"]
    marker = f"{original_verify_description} [smoke-{tag}]"
    updated_verify = req("PATCH", f"/agent-roles/{verify['id']}", {"description": marker})
    assert updated_verify["description"] == marker
    req("PATCH", f"/agent-roles/{verify['id']}", {"description": original_verify_description})
    code, _ = req("DELETE", f"/agent-roles/{verify['id']}", expect=None)
    assert code == 409, f"系统角色删除应被拒，得到 {code}"
    print("系统角色可修改但不可删除:", code)

    # 8. 清理
    req("DELETE", f"/projects/{pid}/role-configs/{custom['id']}")
    # Hub 可下发的 kind=role 均可删除；自定义角色在这里验证并清理。
    req("DELETE", f"/agent-roles/{custom['id']}")
    req("POST", f"/projects/{pid}/archive", None)
    if original_hub is not expected_hub:
        req("PATCH", "/global-settings", {"rules": {"hubEnabled": original_hub}})
    print("OK")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("FAIL:", e, file=sys.stderr)
        sys.exit(1)

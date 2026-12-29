import json
import tempfile
import runpy
import unittest
from pathlib import Path


CLI_PATH = Path(__file__).with_name("deepsonar-api.py")


class DeepSonarApiCliTest(unittest.TestCase):
    def setUp(self):
        self.module = runpy.run_path(str(CLI_PATH), run_name="deepsonar_api_test")
        self.calls = []

        def fake_call(method, path, body=None):
            self.calls.append((method, path, body))
            return {"ok": True}

        for command in self.module["COMMANDS"].values():
            if hasattr(command, "__globals__"):
                command.__globals__["call"] = fake_call

    def run_command(self, key, pos=None, flags=None):
        return self.module["COMMANDS"][key](pos or [], flags or {})

    def test_readiness_and_evidence_queries_are_encoded(self):
        self.run_command(
            "readiness.project",
            ["project-id"],
            {"allow-egress": "true", "material-source": "declared"},
        )
        self.run_command("jobs.events", ["job-id"], {"cursor": "a+b/c=", "limit": "25"})
        self.run_command("jobs.evidence-stream", ["job-id"], {"tail": "true", "limit": "20"})

        self.assertEqual(
            self.calls,
            [
                (
                    "GET",
                    "/projects/project-id/readiness?allow_egress=true&material_source=declared",
                    None,
                ),
                ("GET", "/jobs/job-id/events?cursor=a%2Bb%2Fc%3D&limit=25", None),
                ("GET", "/jobs/job-id/evidence/stream?limit=20&tail=true", None),
            ],
        )

    def test_task_creation_supports_compose_and_scheduling(self):
        self.run_command(
            "tasks.create",
            ["project-id"],
            {
                "title": "组合验证",
                "kind": "compose",
                "seed-finding-ids": "finding-1,finding-2",
                "scheduled-start-at": "2026-08-20T01:00:00.000Z",
                "schedule-beijing-8am": "true",
            },
        )

        self.assertEqual(
            self.calls,
            [(
                "POST",
                "/projects/project-id/tasks",
                {
                    "title": "组合验证",
                    "content": "组合验证",
                    "kind": "compose",
                    "seed_finding_ids": ["finding-1", "finding-2"],
                    "scheduled_start_at": "2026-08-20T01:00:00.000Z",
                    "schedule_beijing_8am": True,
                },
            )],
        )

    def test_task_contract_file_preserves_explicit_input(self):
        contract = {"schema_version": 1, "template_id": "engineering", "template_version": 1,
                    "objective": "修复解析", "allowed_actions": ["read"], "acceptance": ["回归测试通过"]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "contract.json"
            path.write_text(json.dumps(contract), encoding="utf-8")
            self.run_command("tasks.create", ["project-id"], {
                "title": "修复解析", "content": "保留原始需求", "task-contract": "@" + str(path),
            })
        self.assertEqual(self.calls[0][2]["task_contract"], contract)
        self.assertEqual(self.calls[0][2]["content"], "保留原始需求")
        self.assertNotIn("identity", self.calls[0][2]["task_contract"])

    def test_generic_task_contract_preserves_goal_and_acceptance_without_program_rules(self):
        contract = {
            "schema_version": 1, "template_id": "engineering", "template_version": 1,
            "outcome": {"mode": "task_defined"}, "objective": "修复解析器",
            "targets": ["repository:fixture"], "scope": ["parser"],
            "acceptance": ["回归测试通过"], "evidence": ["测试日志和代码位置"],
            "allowed_actions": ["read", "workspace_write"], "required_actions": ["read", "workspace_write"],
        }
        self.run_command("tasks.create", ["project-id"], {
            "title": "修复解析器", "content": "保留原始需求", "task-contract": json.dumps(contract),
        })
        self.assertEqual(self.calls[0][2]["task_contract"], contract)
        self.assertEqual(self.calls[0][2]["content"], "保留原始需求")
        self.assertEqual(self.calls[0][2]["task_contract"]["outcome"], {"mode": "task_defined"})

    def test_missing_acceptance_is_forwarded_for_authoritative_server_feedback(self):
        contract = {"schema_version": 1, "template_id": "engineering", "template_version": 1,
                    "outcome": {"mode": "task_defined"}, "objective": "修复解析器",
                    "targets": ["repository:fixture"], "scope": ["parser"], "evidence": ["测试日志"]}
        self.run_command("tasks.create", ["project-id"], {
            "title": "修复解析器", "task-contract": json.dumps(contract),
        })
        self.assertNotIn("acceptance", self.calls[0][2]["task_contract"])
        self.assertEqual(self.calls[0][2]["task_contract"], contract)

    def test_unknown_bounty_outcome_is_forwarded_without_rule_fabrication(self):
        outcome = {"mode": "bounty_submission", "rules_status": "unknown"}
        contract = {"schema_version": 1, "template_id": "blackbox", "template_version": 1, "outcome": outcome}
        self.run_command("tasks.create", ["project-id"], {
            "title": "观察目标", "content": "规则待补充", "task-contract": json.dumps(contract),
        })
        self.assertEqual(self.calls[0][2]["task_contract"], contract)
        self.assertNotIn("rule_snapshot", self.calls[0][2]["task_contract"]["outcome"])
        self.assertNotIn("outcome", self.calls[0][2])

    def test_supplied_outcome_rule_snapshot_is_forwarded_unchanged(self):
        snapshot = {
            "schema_version": 1, "program_id": "fixture-program", "version": "2026-10",
            "source": {"provenance": "operator_supplied", "reference": "provided-rules.txt", "sha256": "sha256:" + "a" * 64},
            "targets": [{"id": "target", "type": "api", "reference": "http://127.0.0.1:8080", "baseline": "fixture-v1"}],
            "rules": [{"id": "impact", "kind": "requirement", "description": "提供影响证据"}],
        }
        contract = {"schema_version": 1, "template_id": "blackbox", "template_version": 1,
                    "outcome": {"mode": "bounty_submission", "rules_status": "supplied", "rule_snapshot": snapshot}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "contract.json"
            path.write_text(json.dumps(contract), encoding="utf-8")
            self.run_command("tasks.create", ["project-id"], {"title": "核对规则", "task-contract": "@" + str(path)})
        self.assertEqual(self.calls[0][2]["task_contract"], contract)

    def test_task_creation_rejects_invalid_seed_combinations(self):
        with self.assertRaisesRegex(self.module["ApiError"], "standard 任务禁止"):
            self.run_command(
                "tasks.create", ["project-id"],
                {"title": "bad", "kind": "standard", "seed-finding-ids": "finding-1"},
            )
        with self.assertRaisesRegex(self.module["ApiError"], "compose 任务必须"):
            self.run_command("tasks.create", ["project-id"], {"title": "bad", "kind": "compose"})

    def test_task_update_patches_title_and_content(self):
        self.run_command(
            "tasks.update",
            ["canvas-id"],
            {"title": "更正标题", "content": "补充完成标准"},
        )
        self.assertEqual(
            self.calls,
            [(
                "PATCH",
                "/tasks/canvas-id",
                {"title": "更正标题", "content": "补充完成标准"},
            )],
        )
        with self.assertRaisesRegex(self.module["ApiError"], "至少提供 --title 或 --content"):
            self.run_command("tasks.update", ["canvas-id"], {})

    def test_fact_ledgers_messages_and_provision_limit_use_current_contract(self):
        self.run_command(
            "facts.list", ["canvas-id"],
            {"verification-status": "needs_human", "evidence-kind": "review,test", "limit": "20"},
        )
        self.run_command("facts.get", ["canvas-id", "node-id"])
        self.run_command("facts.verify", ["canvas-id", "node-id"], {"status": "verified", "note": "人工确认"})
        self.run_command("canvases.broadcasts", ["canvas-id"], {"limit": "10"})
        self.run_command("messages.list", ["canvas-id"], {"limit": "30"})
        self.run_command(
            "messages.send", ["canvas-id"],
            {
                "message-id": "message-id",
                "target-kind": "job",
                "target-node-id": "target-node-id",
                "body": "继续验证",
                "attachment-version-ids": "version-1,version-2",
            },
        )
        self.run_command("settings.update", flags={"max-concurrent-provisioning": "1"})

        self.assertEqual(
            self.calls,
            [
                ("GET", "/canvases/canvas-id/facts?limit=20&verification_status=needs_human&evidence_kind=review%2Ctest", None),
                ("GET", "/canvases/canvas-id/facts/node-id", None),
                ("PATCH", "/canvases/canvas-id/facts/node-id/verification", {"status": "verified", "note": "人工确认"}),
                ("GET", "/canvases/canvas-id/broadcasts?limit=10", None),
                ("GET", "/canvases/canvas-id/messages?limit=30", None),
                (
                    "POST", "/canvases/canvas-id/messages",
                    {
                        "message_id": "message-id",
                        "target": {"kind": "job", "node_id": "target-node-id"},
                        "body": "继续验证",
                        "attachment_version_ids": ["version-1", "version-2"],
                    },
                ),
                ("PATCH", "/global-settings", {"rules": {"maxConcurrentProvisioning": 1}}),
            ],
        )

    def test_project_settings_rejects_every_roles_value_before_any_request(self):
        for value in ("explore,analyze", "null", "", None, True):
            for extra in ({}, {"rules": '{"maxHubRounds": 8}'},
                          {"finding-protocol": '{"mode": "hybrid"}'},
                          {"rules": "invalid JSON", "finding-protocol": "invalid JSON"}):
                with self.subTest(value=value, extra=extra):
                    with self.assertRaisesRegex(self.module["ApiError"], "角色由 Hub/Job 选择.*CLI/Provider 项目授权仍有效"):
                        self.run_command("project-settings.update", ["project-id"], {"roles": value, **extra})
                    self.assertEqual(self.calls, [])
        for argument in ("--roles=null", "--roles="):
            pos, flags = self.module["parse_flags"](["project-id", argument, "--rules", "{}"])
            with self.assertRaisesRegex(self.module["ApiError"], "--roles 已移除"):
                self.run_command("project-settings.update", pos, flags)
            self.assertEqual(self.calls, [])

    def test_project_settings_keeps_rules_and_finding_protocol(self):
        rules = {"maxHubRounds": 8, "minVerifySeverity": "high"}
        protocol = {"mode": "hybrid", "allowed_profiles": ["vulnerability", "engineering"]}
        for fields in ({"rules": rules}, {"finding_protocol": protocol},
                       {"rules": rules, "finding_protocol": protocol}):
            flags = {key.replace("_", "-"): json.dumps(value) for key, value in fields.items()}
            self.run_command("project-settings.update", ["project-id"], flags)
            self.assertEqual(self.calls[-1], ("PATCH", "/projects/project-id/settings", fields))
        with self.assertRaisesRegex(self.module["ApiError"], "至少提供 --rules 或 --finding-protocol"):
            self.run_command("project-settings.update", ["project-id"])
        self.assertEqual(len(self.calls), 3)

    def test_credential_read_and_refresh_use_distinct_methods(self):
        self.run_command("credentials.models", ["credential-id"])
        self.run_command("credentials.models-refresh", ["credential-id"])
        self.run_command(
            "credentials.compatibility",
            ["credential-id"],
            {"agent-cli": "codex", "model": "gpt 5"},
        )

        self.assertEqual(
            self.calls,
            [
                ("GET", "/credentials/credential-id/models", None),
                ("POST", "/credentials/credential-id/models", None),
                (
                    "GET",
                    "/credentials/credential-id/compatibility?agent_cli=codex&model=gpt+5",
                    None,
                ),
            ],
        )

    def test_transfer_and_registry_bodies_match_current_contract(self):
        self.run_command("runtime-images.registry-channel", flags={"channel": "aliyun-acr"})
        self.run_command(
            "exports.create",
            flags={"project-id": "project-id", "preset": "project_full", "include-blobs": "true"},
        )
        self.run_command(
            "imports.apply",
            ["import-id"],
            {"mode": "create_new", "project-name": "restored"},
        )

        self.assertEqual(
            self.calls,
            [
                ("PATCH", "/runtime-images/registry/channel", {"channel": "aliyun-acr"}),
                (
                    "POST",
                    "/projects/project-id/exports",
                    {"preset": "project_full", "include_blobs": True},
                ),
                (
                    "POST",
                    "/imports/import-id/apply",
                    {"mode": "create_new", "project_name": "restored"},
                ),
            ],
        )

    def test_goal_commands_support_file_and_validate_arguments(self):
        with tempfile.TemporaryDirectory() as directory:
            goal_path = Path(directory) / "goal.md"
            goal_path.write_text("# 审计目标\n至少 5 条高危漏洞。\n", encoding="utf-8-sig")
            self.run_command("goal.get", ["project-id"])
            self.run_command("goal.set", ["project-id"], {"goal": "@" + str(goal_path), "max-concurrent-tasks": "2"})
            self.run_command("goal.new-round", ["project-id"], {"goal": "第二轮聚焦鉴权绕过", "max-concurrent-tasks": "5"})
            self.run_command("goal.state", ["project-id"], {"action": "pause"})
            self.run_command(
                "goal.message",
                ["project-id"],
                {"body": "优先验证登录链路", "message-id": "msg-1", "round-id": "round-1"},
            )

        self.assertEqual(
            self.calls,
            [
                ("GET", "/projects/project-id/goal-autopilot", None),
                (
                    "PUT",
                    "/projects/project-id/goal-autopilot/goal",
                    {"goal_text": "# 审计目标\n至少 5 条高危漏洞。", "max_concurrent_tasks": 2},
                ),
                (
                    "POST",
                    "/projects/project-id/goal-autopilot/rounds",
                    {"goal_text": "第二轮聚焦鉴权绕过", "max_concurrent_tasks": 5},
                ),
                ("PATCH", "/projects/project-id/goal-autopilot/state", {"action": "pause"}),
                (
                    "POST",
                    "/projects/project-id/goal-autopilot/messages",
                    {"body": "优先验证登录链路", "message_id": "msg-1", "goal_round_id": "round-1"},
                ),
            ],
        )

        with self.assertRaisesRegex(self.module["ApiError"], "--goal"):
            self.run_command("goal.set", ["project-id"], {})
        with self.assertRaisesRegex(self.module["ApiError"], "--goal 不能为空"):
            self.run_command("goal.set", ["project-id"], {"goal": "   "})
        with self.assertRaisesRegex(self.module["ApiError"], "1-5"):
            self.run_command("goal.set", ["project-id"], {"goal": "valid", "max-concurrent-tasks": "6"})
        with self.assertRaisesRegex(self.module["ApiError"], "1-5"):
            self.run_command("goal.new-round", ["project-id"], {"goal": "valid", "max-concurrent-tasks": "0"})
        with self.assertRaisesRegex(self.module["ApiError"], "pause、resume 或 recheck"):
            self.run_command("goal.state", ["project-id"], {"action": "stop"})
        with self.assertRaisesRegex(self.module["ApiError"], "--body"):
            self.run_command("goal.message", ["project-id"], {})

    def test_delivery_summary_reports_exports_and_task_content_file(self):
        text_calls = []
        byte_calls = []

        def fake_call_text(method, path):
            text_calls.append((method, path))
            return "ReportDocument(title='demo')"

        def fake_call_bytes(method, path, data=None, content_type=None, extra_headers=None):
            byte_calls.append((method, path))
            return b"<!doctype html><title>demo</title>", {"content-type": "text/html; charset=utf-8"}

        for command in self.module["COMMANDS"].values():
            if hasattr(command, "__globals__"):
                command.__globals__["call_text"] = fake_call_text
                command.__globals__["call_bytes"] = fake_call_bytes

        self.run_command(
            "delivery.summary",
            [],
            {"batch": "b1", "baseline-status": "verified", "verdict": "pass", "search": "auth", "limit": "50"},
        )
        self.run_command(
            "delivery.summary",
            ["project-id"],
            {"limit": "10"},
        )
        self.assertEqual(
            self.calls,
            [
                (
                    "GET",
                    "/delivery-summary?delivery_batch=b1&baseline_status=verified&delivery_verdict=pass&search=auth&limit=50",
                    None,
                ),
                ("GET", "/projects/project-id/delivery-summary?limit=10", None),
            ],
        )

        with self.assertRaisesRegex(self.module["ApiError"], "1-200"):
            self.run_command("delivery.summary", [], {"limit": "201"})

        self.assertEqual(
            self.run_command("reports.openui", ["report-1"], {}),
            "ReportDocument(title='demo')",
        )
        self.assertEqual(text_calls, [("GET", "/reports/report-1/openui")])

        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "out.html"
            res = self.run_command("reports.html", ["report-1"], {"out": str(out_path)})
            self.assertEqual(byte_calls, [("GET", "/reports/report-1/html")])
            self.assertTrue(out_path.is_file())
            self.assertIn("<title>demo</title>", out_path.read_text(encoding="utf-8"))
            self.assertEqual(res["ok"], True)

            task_file = Path(tmp) / "task.md"
            task_file.write_text("# 长任务说明\n保留边界与验收。", encoding="utf-8")
            self.calls.clear()
            self.run_command("tasks.create", ["project-id"], {"title": "长任务", "content": f"@{task_file}"})
            self.assertEqual(
                self.calls,
                [
                    (
                        "POST",
                        "/projects/project-id/tasks",
                        {"title": "长任务", "content": "# 长任务说明\n保留边界与验收。", "kind": "standard"},
                    )
                ],
            )


if __name__ == "__main__":
    unittest.main()

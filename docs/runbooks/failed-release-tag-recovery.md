# 失败发布恢复：经授权删除并重建同名 Git tag

> 状态：**运维应急手册（Runbook）**。仅适用于**尚未成功正式发布**的失败版本，且必须先取得用户明确授权；**已正式发布的版本 tag 不可变**。本流程不豁免 [`AGENTS.md`](../../AGENTS.md#发布前的文档保鲜发版硬门) 与 [`RELEASE_RUNTIME_IMAGES.md`](../RELEASE_RUNTIME_IMAGES.md) 的发布硬门。
> 同步日期：2026-12-15

1. **先核对并留证**：检查现有 Release、各 registry 通道标签/digest、descriptor/catalog 及在途任务；留存旧 tag SHA、解引用 commit SHA、失败 run 链接及已产出镜像证据；并行发布未协调时禁止删 tag。
2. **修复先合主线，再确认版本**：修复走正常 review/merge，重新 `git fetch origin main` 核对修复已合入且与目标 tag、`CHANGELOG.md` 一致；若 `main` 已推进到新版本或有更高 tag，先停下协调，不降级 changelog 门禁。
3. **最终 SHA 验收**：完成文档保鲜、changelog 校验、该 SHA 核心 CI 与适用双架构原生及真实 Job 验收；纯文档合并未触发 `push@main` 时手动触发并核对 SHA。同时核对发布复制的 timeout、重试、退避、串行耗时与 job 总预算，无日志证据不臆断根因。
4. **指向最新已核验 `main` 重建**：前置全部满足后删除远端与本地旧 tag 并确认删除；重建前再次 fetch 核对 `main`，显式指向当前已验收 `main` commit（不沿用旧固定 SHA），推送后核对远端解引用 SHA；回退旧 tag 同样产生外部效果，不得静默执行。
5. **核对新 run 源码**：推送 `v*` 触发 `.github/workflows/release.yml` 后核对新 run 的 `head_sha`、checkout SHA 与 tag 解引用 SHA 一致；直接 rerun 旧 run 仍用旧 ref/SHA，不等于应用了新脚本。
6. **Git tag 与镜像分离处理**：删 tag 不删 GHCR / ACR / Docker Hub 镜像，勿默认清空 registry。Reverse 已有 index/payload 与本轮双架构 runnable manifest 完全匹配时保留原 index bytes/digest 仅补缺通道；不匹配或 digest 冲突时 fail closed 并协调新版本，严禁覆盖不可变镜像。
7. **完整闭环收口**：新 Release workflow 须实际成功并取得真实 `reverse.json`、各通道 descriptor/inspect 证据、通过双平台 catalog 门禁，完成回写与正式 GitHub Release/附件；部分成功须如实保留为阻塞。

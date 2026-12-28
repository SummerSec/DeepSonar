<a name="official-runtime-image-registry-contract-issue-70-slices-abc"></a>

# 官方运行时镜像目录契约（Issue #70，切片 A+B+C）

> 状态：已实现（as-built）。#964 已实现当前产品目录投影和已退役产品拒绝规则；已补齐官方目录 `versions[].tools` 声明与 `runtime_image_versions.tools_json` 同步入库。
> 同步日期：2026-12-24
>
> 发布记录（2026-10-15）：v0.5.5 已发布，Reverse `0.5.5` 及三个渠道的 inspect 证据已回写内置目录。当时 v0.5.6 处于发布准备阶段（#736 / #730 / #734），发布仍须以标签触发的 Release 工作流证据为准。
>
> 索引：[`README.md`](README.md)。发布流程：[`RELEASE_RUNTIME_IMAGES.md`](RELEASE_RUNTIME_IMAGES.md)。

切片 A 和 B 定义镜像目录的信任边界，以及目录采信的发布证据。切片 C 由 Scheduler 管理全局渠道选择器。镜像解析和 Job 快照均使用所选渠道的不可变引用。所选渠道缺少引用时，操作直接失败。

实际准备镜像时，如果拉取遇到暂时性传输错误（如超时、EOF 或 OSS 错误），只有目录中已有 inspect 证据证明另一渠道的引用指向同一规范摘要（canonical digest），才能改用该引用重试。拉取后还须按冻结的摘要校验本地镜像。

这种传输重试不会改变全局渠道、所选版本或历史 Job 快照。摘要缺失、引用未经验证或摘要不一致时，系统拒绝切换引用并终止操作。

<a name="scheduler-refresh-timing"></a>

## Scheduler 刷新间隔

`DEEPSONAR_RUNTIME_REGISTRY_SYNC_SEC` 必须是正整数，单位为秒。换算成毫秒后，数值必须在 Node 定时器的有效范围内。上下限和默认值以 [`runtime-image-registry-timing.ts`](../apps/scheduler/src/runtime-image-registry-timing.ts) 为准（2026-12-06 核对）。

- **常规启动**：未设置或值为空时使用默认值。显式设置为零、负数、小数、非有限值或超出范围的值时，也使用同一安全默认值，并在 `configInputErrors` 中记录该字段。
- **受控升级预检**：对于上述无效值，预检 CLI 不接受回退到默认值，而是在 `environment.DEEPSONAR_RUNTIME_REGISTRY_SYNC_SEC` 处报告 `INVALID_BOOTSTRAP_VALUE` 并阻止升级。零值**不会**禁用同步，原有预检也会拒绝零值。预检现在还会拒绝过去允许的小数和过大的正数。

升级前，如需使用默认值，请从部署环境和进程环境中移除该键；也可将其改为有效整数。详见[受控升级部署说明](../deploy/README.md#受控升级与中断恢复740)。

定时器在计算常规刷新间隔或较短的回退重试间隔之前，还会独立对不安全的毫秒值做规范化处理，避免 Node 因间隔溢出或过小而进入高频循环。启动检查和失败重试沿用现有的有界重试计划。离线刷新不会授予网络访问权限，也不会改变目录的信任边界。

回归测试针对每个有效和无效输入，分别检查常规启动解析和实际预检 CLI 的行为。测试已接入 `pnpm ci:unit:runtime-images`。本地测试不能替代对最终 SHA 的 GitHub Actions 结果核验。

<a name="current-product-retirement-projection-964"></a>

## 当前产品目录如何排除已退役产品（#964）

Scheduler 先完整校验来自远端、上传或内置的原始资产，再按[共享退役策略](../packages/shared-types/src/runtime-image-retirement.ts)精确匹配已退役产品。当前目录排除这些产品，并用服务端管理的投影元数据 `excluded_retired_image_keys` 声明排除项。目录保留来源、平台、数据陈旧状态等元数据及其他所有有效产品。

过滤后的 JSON **不是**原始签名发布资产，不得将其作为原签名的输入。即使数据库中的历史记录可信，也不能通过目录覆盖配置将已退役产品重新加入目录。已有的不可变 Job 快照、Evidence 和审计记录保持不变，不能据此授权新的执行。

对于已退役产品，管理 API 拒绝新的准入、启用、重新扫描和拉取请求，返回 `410` / `error_code: RUNTIME_IMAGE_RETIRED`。直接按版本 ID 解析时也适用此规则。已排队的拉取任务和准入扫描会在对外拉取前再次检查。标签跟踪和定期重新扫描不得为已退役产品创建任务。

软件防护和 CI 回归测试已实现。尚未执行运维清理或垃圾回收（GC），两者均不是软件验收的前提。详见[退役边界](DEPRECATIONS.md#软件拒绝边界9642026-11-07-核对)。

<a name="v2-shape"></a>

## v2 数据结构

目录载荷使用 `schema: "deepsonar.registry/v2"`（或 `schema_version: 2`）。每个产品版本只有一条规范的多平台记录，可以保留未选中的历史版本。

顶层 `platform_version` 是 GitHub Release、scheduler、web 和 admission 的标签，与各产品的 `versions[].version` 相互独立。`min_runtime_image` 指定平台要求的最低镜像版本，由 `version` 和可选的 `by_image_key` 覆盖项组成。如果所选官方版本低于该下限，系统会在冻结任务或 Job 快照前拒绝操作，返回 `RUNTIME_IMAGE_BELOW_PLATFORM_MIN`。

**目录复用条件。** 规范摘要必须完全一致，或有证据证明候选不可变索引中的可运行平台清单摘要与已测试的摘要集合完全一致。仅命中源码缓存或指纹不足以证明可以复用。不得跳过内容比对直接选择目录首条记录。

对于 Chrome Audit/Test/Fuzz，如果两个架构都命中缓存，发布流程会从每个已测试的封装（wrapper）或索引中解析出对应平台唯一的可运行清单（manifest），再与目录中的不可变候选索引逐项比对 `linux/amd64` 和 `linux/arm64` 的清单摘要映射。比对不包含证明材料描述符（attestation descriptor）。可运行平台缺失、重复、存在歧义或超出预期，或 inspect、解析出错时，发布流程均会终止。

- 载荷一致时，即使封装或证明材料的元数据不同，也保留候选版本和规范摘要。
- 载荷不一致或目录中没有匹配项时，使用已测试的缓存子镜像组装新索引，发布到所有已配置渠道，并重新收集 inspect 证据。

目录最终选定的摘要所指向的索引必须包含已测试的子清单。其他调用方仍按规范摘要完全一致的规则复用。复用时不得凭空生成与 `platform_version` 相同的产品版本号。

**独立的最终发布检查。** `agent-harness/check-runtime-catalog-platforms.mjs` 要求集齐 12 份原生冒烟测试产物（这六个产品各覆盖两个目标平台）。检查脚本严格沿用 Scheduler 的最新版本排序规则，解析每个渠道和平台组合实际选中的记录。仅有历史记录匹配，不能证明 Scheduler 会选中哪个载荷。

每个可用渠道内，amd64 和 arm64 必须选中同一条双平台规范记录。两个平台分别选中不同记录时，检查明确拒绝放行。该检查只验证目录的批量选择和最新版本选择，不会覆盖已有 Job 冻结或固定的摘要。未选中的历史记录仍然有效。

检查脚本解析已测试的可运行清单，并对生成的目录所选的不可变 GHCR 索引和每个可用的可选渠道索引重新执行 inspect。出现以下任一情况，发布流程都会在上传资产或回写内置目录前终止：

- 未选中记录或选择结果有歧义；
- 任一可用渠道选中的载荷已过时；
- 测试产物缺失或重复；
- inspect 或解析失败。

缓存命中标记、版本标签和描述符提供的摘要都不能作为证明。目录校验规则的修正不改变运行时镜像的构建输入和指纹。v0.5.4 的其他变更（包括 #718 的共享手动输入）仍可能要求重新构建。能否复用缓存取决于实际指纹和冒烟测试门禁。

```json
{
  "schema": "deepsonar.registry/v2",
  "schema_version": 2,
  "platform_version": "0.2.10",
  "min_runtime_image": { "version": "0.2.7", "by_image_key": {} }
}
```

每个产品版本使用一条规范的多平台记录：

```json
{
  "version": "0.1.6",
  "digest": "sha256:<64 lower-case hex>",
  "platforms": ["linux/amd64", "linux/arm64"],
  "size_bytes": 215224931,
  "registry_refs": {
    "github": "ghcr.io/summersec/deepsonar-base@sha256:<same digest>",
    "dockerhub": "docker.io/sumsec/deepsonar@sha256:<same digest>"
  },
  "registry_evidence": {
    "github": {
      "available": true,
      "ref": "ghcr.io/summersec/deepsonar-base@sha256:<same digest>",
      "inspect_digest": "sha256:<same digest>",
      "provenance": "build-push+inspect"
    },
    "dockerhub": {
      "available": false,
      "provenance": "unavailable",
      "reason": "credentials_missing"
    },
    "aliyun-acr": {
      "available": false,
      "provenance": "unavailable",
      "reason": "credentials_missing"
    }
  }
}
```

**渠道引用与证据。** `registry_refs` 只允许使用 `github`、`dockerhub` 和 `aliyun-acr` 三个键。省略某个键表示对应渠道不可用。`registry_evidence` 为必填字段，必须且只能包含这三个渠道的条目。

- 可用渠道的证据必须与 `registry_refs` 中已有的对应引用和规范摘要一致。发布基线要求 GitHub 渠道可用且已有 inspect 证据。可用渠道的 `provenance` 取值固定：GitHub 为 `build-push+inspect`，Docker Hub 和 ACR 为 `cross-registry-copy+inspect`。
- 不可用的可选渠道条目只能包含 `available:false`、`provenance:"unavailable"` 和非空原因。原因必须是单行标记，长度为 1 至 128 个 ASCII 字符。

所有已提供的引用都必须是不可变的 OCI 摘要引用。规范化后的摘要必须与规范摘要 `digest` 完全一致。规范化后的引用不得重复。

元数据来源（`remote`、`bundled` 或 `upload`）是独立的顶层字段，不是 OCI 渠道。`fallback`、`error` 和 `checked_at` 由 Scheduler 在解析后添加，上传的目录不得包含这些字段。

<a name="release-evidence-and-channel-availability"></a>

## 发布证据与渠道可用性

`v*` 发布工作流按固定顺序发布：ACR（如已配置）、GHCR、Docker Hub（如已配置）。跨仓库复制采用有上限的指数退避重试。任一已配置渠道发布失败时，工作流会设置 `CHANNEL_PUBLISH_FAILED`。此时 `record-runtime-image-digest.mjs` 拒绝写入描述符，发布流程无法生成或上传不完整的目录。

Docker Hub 和 ACR 凭据均为可选项。渠道不可用时，`registry_records.<channel>` 会记录 `available:false`、`provenance:"unavailable"` 和原因，不会为该渠道输出占位主机名或规范摘要。

记录脚本对每个可用渠道的目标引用执行 `docker buildx imagetools inspect`，要求可读输出中的 `Digest:` 与构建产生的规范摘要一致。脚本只输出经此检查的摘要引用，同时记录镜像体积门禁所需的 GHCR 平台描述符和大小证据。

发布作业要求 11 个官方产品（#952 退役调整后）各有一份描述符。每个产品版本生成一条规范的 v2 记录，所有平台合并在同一个 `versions[]` 条目中。摘要命中时可以保留历史版本。发布作业校验结果后，将 `runtime-image-registry-v2.json` 作为发布资产上传，并更新内置的 v2 备用目录。

解析器要求公开的 v2 目录提供经 inspect 核验的 GitHub 证据。如果内部提供的条目只有渠道信息而没有 `image_ref`，Scheduler 在应用目录时还会撤销旧逻辑遗留的 GitHub 优先状态，而不是改选其他渠道。

**Reverse 发布门禁。** `deepsonar-reverse` 是必需产品。`release.yml` 已接入其发布流程（#723）：

- `reverse-image-builds` 构建原生 amd64 和 arm64 子镜像，并对两者执行 REA/Ghidra 冒烟测试和真实 OpenSandbox Job 检查。
- `reverse-images` 组装规范索引，向每个已配置渠道发布并执行 inspect，随后写入 `reverse.json`。最终的 Release 作业依赖此作业。

v0.5.5 已成功发布，Reverse `0.5.5`（`sha256:45b538274f513933135bd895d7350d51c7c0a557e5784a77e74b4be9b82820b8`）及三个渠道的 inspect 证据已回写内置目录。仅接入工作流不能作为后续版本的发布证据。目录不得静默遗漏该产品，也不得使用伪造的描述符。

**OCI 引用校验。** 纯校验逻辑位于 `apps/scheduler/src/runtime-image-registry-contract.ts`。其 OCI 解析器拒绝 URL、用户信息、端口、仅含标签而无摘要的引用、查询参数、片段或转义语法、路径穿越或空路径段、含大写字母或有歧义的主机名，以及格式错误的 sha256 摘要。

GitHub 和 Docker Hub 分别采用服务端指定的规范路径 `ghcr.io/summersec` 和 `docker.io/sumsec`。内置 ACR 策略只允许精确匹配当前发布的官方端点 `crpi-6s5wwv0nhl6dq1l0.cn-hangzhou.personal.cr.aliyuncs.com/summersec`。其他 ACR 端点必须由服务端策略授权。Agent、Hub、任务或目录内容均无权自行授权。

<a name="v1-compatibility"></a>

## v1 兼容性

系统仍接受 `deepsonar.registry/v1`（或数值形式的 `schema_version: 1`）。校验器逐一校验旧版 `image_ref`，并将其规范化为仅含一个条目的 `registry_refs` 映射。因此，现有 GHCR 目录对应的映射为 `{ "github": "..." }`。系统同时保留 `image_ref`，供现有目录、应用和解析逻辑使用。

即使已配置 ACR 凭据，v1 生成器也始终输出固定的 GHCR 投影。ACR 和 Docker Hub 的分渠道引用由 v2 发布器生成。系统拒绝未知的 schema 版本。

为兼容旧版 v1 结构，同一镜像可以多次使用同一个规范化引用，前提是每个重复条目都声明非空的平台集合，且这些集合两两不相交。这对应历史上每个版本只列一个平台的多架构别名形式。平台重叠、缺少平台声明、跨镜像重复以及 v2 中的任何重复引用均会被拒绝。v2 发布器必须将这些平台合并为一个规范版本。

<a name="slice-c-channel-selector"></a>

## 切片 C：渠道选择器

当前数据库基线中，全局单例设置 `global_settings.runtime_registry_channel` 的默认值为 `aliyun-acr`。只能通过需要身份认证的 Scheduler API 修改该设置。

| 方法 | 路径 | 权限范围 | 契约 |
| --- | --- | --- | --- |
| GET | `/runtime-images/registry` | `images:read` | 返回解析后的目录和 `selected_channel`。 |
| PATCH | `/runtime-images/registry/channel` | `images:manage` | 请求体严格限定为 `{ "channel": "github"\|"dockerhub"\|"aliyun-acr" }`。不接受额外字段，也不允许通过查询参数或环境变量覆盖。使用项目范围的令牌时返回 `403 PROJECT_SCOPE_FORBIDDEN`。镜像缺失或仍在准备时，返回 `202 preparing/saved:false` 和当前 `pull-status`。在后续重试成功保存设置之前，原渠道继续生效。 |

渠道更新的审计事件为 `runtime_image.registry_channel_update`。创建 Job 时，Scheduler 在事务锁保护下读取渠道设置，将所选渠道及不可变摘要和引用冻结在 `agent_snapshot_json` 中。修改渠道设置不会重写已有 Job 快照。

<a name="slice-c-boundary"></a>

## 切片 C：功能边界

Web 界面在镜像市场页提供平台全局的 `selected_channel` 选择器，选项固定为 `github`、`dockerhub` 和 `aliyun-acr`。镜像来源选择与 CPU 架构或平台筛选相互独立。修改渠道需要 `images:manage` 权限。界面不接受任意镜像仓库 URL 或自定义来源输入。

界面会显示加载状态、`403` 错误和渠道更新状态。镜像准备期间，选择器保持显示待切换的目标渠道。正在进行的拉取显示在共享进度面板中，不会被误报为渠道切换失败。切换成功后，界面刷新目录元数据和镜像市场列表。

上述界面行为、按指定渠道拉取镜像和不可变 Job 快照共同构成 Issue #70 的完整范围。

## tools_manifest_sha256 口径（#629 / #633 / #636）

官方目录当前登记的是镜像内嵌的 `manifest.sha256`，其值可能与 `sha256sum` 按文件字节计算的哈希值不同。Scheduler 和 OpenSandbox 在准备运行环境时**接受任一口径的匹配结果**。

本地采纳和本地官方镜像登记时，Scheduler 移除清单中的 `sha256` 字段，用 `JSON.stringify` 序列化正文并重算摘要。只有声明值与重算值一致才登记正文摘要。声明值无效或不匹配时，探测不返回摘要或工具列表。清单未声明摘要时，登记完整文件的字节摘要。随后同步同一份官方清单不会触发覆盖告警，正文摘要变化仍会触发告警。

不要将手动执行 `UPDATE runtime_image_versions.tools_manifest_sha256` 作为长期缓解措施。远端目录提供非空值时，目录同步逻辑中的 `COALESCE(EXCLUDED, existing)` 会覆盖手动写入的值。

部署后使用 `GET /runtime-images/contract-selftest` 核对，详见 [`RUNTIME_IMAGE_CONTRACT_DEPLOY.md`](RUNTIME_IMAGE_CONTRACT_DEPLOY.md)。可选的显式字段 `tools_manifest_sha256_scope` 留待后续发布管线统一处理，现有 schema 保持不变。

## `versions[].tools` 与 `runtime_image_versions.tools_json` 同步

- 官方目录版本条目支持可选字段 `tools`（由发布流水线从镜像内 `/opt/deepsonar/tool-manifest.json` 规范化提取，格式为 `{ name, version, capabilities?, source? }[]`，解析与严格校验见 `apps/scheduler/src/runtime-image-tools.ts` 与 `agent-harness/generate-runtime-image-registry.mjs`）。
- 同步入库（`applyOfficialRuntimeCatalog`）、本地采纳（`adopt-local` / `official-digest` 本地探测）与 `apps/image-admission` 准入扫描均将规范化后的工具列表写入 `runtime_image_versions.tools_json`；若后续同步输入缺少 `tools`（空数组），保留数据库中已有非空 `tools_json` 不覆盖清空。
- 远端发布清单某官方版本缺少 `tools` 时，若随包内置目录存在同 `(image_key, digest)` 或 `(image_key, tools_manifest_sha256)` 声明，Scheduler 合并补齐该工具清单；`list_available_runtime_images` 透出规范化工具名列表 `tools`。
- `runtime_image_versions.tools_json` 同时是宿主机侧工具观测切面（`apps/scheduler/src/domains/runtime-image/tool-usage-observer.ts`）的唯一白名单输入。后续新接入镜像或新增工具在 `/opt/deepsonar/tool-manifest.json`（及 `versions[].tools`）如实声明，并确保主命令名与 `tools_json[].name` 对齐（或登记于 `SAFE_COMMAND_ALIASES`），即自动纳入使用观测，无需在容器内埋点。

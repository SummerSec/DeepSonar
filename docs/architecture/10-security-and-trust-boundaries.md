# 10 安全与信任边界

> 状态：**as-built**（#741；#767/#775/#1768/#1873 同步）。标出用户、模型、执行环境、镜像、导入包和设备之间的信任边界及跨界校验点。
> 同步日期：2027-01-02

DeepSonar 把用户输入、模型输出、第三方镜像、导入包、设备和外部 Provider 都当作不可信或可能失效的边界对象。Scheduler 是可信执行内核，持有最小必要的控制权；PostgreSQL、Canvas、Evidence 和 Sandbox 各自保存不同真相。安全设计事实见 [DESIGN.md](../../DESIGN.md)、[DEVICE_ACCESS.md](../DEVICE_ACCESS.md) 和 [AI_NATIVE_TRUSTED_KERNEL.md](../AI_NATIVE_TRUSTED_KERNEL.md)。

## 信任边界图

```mermaid
flowchart LR
    user[用户/浏览器] -->|管理 token| web[Web/API 边界]
    web -->|项目 scope| scheduler[Scheduler 可信内核]
    model[Agent/模型输出] -->|Job capability + 严格 Control| scheduler
    scheduler -->|事务/状态| db[(PostgreSQL)]
    scheduler -->|脱敏 Evidence/Blob| blob[(Silo/Blob 存储)]
    scheduler -->|网关请求| provider[Model Provider]
    scheduler -->|只读精确授权请求| authority[Trusted target authority]
    scheduler -->|快照/租约/效果| sandbox[OpenSandbox/沙箱]
    sandbox --> agent[不可信代码、CLI、工具]
    release[Release] --> registry[Registry]
    admission[镜像准入] -->|pull/inspect| registry
    admission -->|写入 runtime_image* 管理表| db
    import[导入包] -->|hash/scope/provenance| scheduler
    scheduler -->|短期租约| broker[Device Broker]
    broker --> rig[不可信设备 rig/设备]
```

箭头不是信任继承：通过一次校验只允许当前操作，不能让模型、authority、沙箱或设备成为管理主体。Plane 当前没有集成接口，只作为未来扩展占位；沙箱内的代码可以失败或恶意输出，不能直接连接 PostgreSQL、管理 API、凭据或其他项目的文件。

## 跨边界校验点

| 跨界 | 校验和隔离 | 失败处理 |
| --- | --- | --- |
| 用户/Web → Management | token hash/prefix、scope、项目 path、请求 schema、审计；Web 不挂载 DB/Blob | 认证/授权拒绝，不产生领域副作用 |
| Prometheus → `GET /metrics`（#2061） | 指标跨项目汇总。输出前同时核验 `admin` 和 `projectId === null`，不按项目过滤或授权 | 启用认证时未认证返回 `401`。项目 Token（含 `admin`）、零权限 Token 和普通用户返回 `403`。拒绝写审计，不生成指标正文 |
| 人工处置 → Finding、Verify 与单项报告 | 按同一 Finding 的全部处置审计识别人工引用，含原有证据再次引用。独立验证和单项报告不引入这些引用 | 无 `tasks:read` 时过滤历史 Job 投影；含人工引用或无法核实输入的受限报告拒绝下载。见[接口规则](09-interface-specs.md#人工确认漏洞存在1264) |
| 用量账本 → Web | 按项目限制汇总，任务排行、受影响任务与画布筛选另验 `tasks:read` | 仅有 `projects:read` 时只返回汇总。指定画布时先验权限，不披露画布是否存在。切换项目或撤权后清除旧结果 |
| Agent/模型 → Control | capability token、Job/Canvas/project 绑定、snapshot hash、operation allowlist、严格 shared schema、引用可见性、预算、幂等 | 401/403/409/422/429 或 RepairFeedback；不接受普通文本伪造事件 |
| Scheduler → Trusted target authority | 仅使用 Scheduler 宿主配置的 URL、authority ID、secret 引用和动作链；请求绑定项目/目标/认证主体/tenant/role/resource、必需前置条件、内容与契约 SHA、派生 revision 和 freshness；response 严格复核作用域、精确动作、前置条件、authority revision 与 expiry | deny、撤权、过期、配置漂移、binding/前置条件不匹配、超时、重定向、secret 缺失或响应越界均 fail closed；secret 不进 Job snapshot、audit、feedback 或 Evidence，authority 不执行目标动作 |
| 第三方 Git Skill 源 → 已批准全局目录 | 全局管理授权；sync 只stage，审批精确绑定候选 hash、epoch、调用者期望实例及 source instance/repo/branch，并校验原 CAS bytes、来源、commit、模块数量与内容 hash；发布/heal/审计同事务 | SHA 未变但缺损不能报健康；旧审批、配置漂移、取消、disabled 或跨来源候选 fail closed；全局 enabled 不得由项目受限主体修改 |
| 官方发行 → 全局 Skill 目录 | 固定随包摘要或固定仓库及发布工作流证明，校验提交字节、发行摘要、版本与文档清单。发布前重验源实例和授权。 | 异常保留上版，停用和撤销优先。 |
| 项目知识/跨项目 Skill → Job | #752 分支只冻结本项目 active 或精确获授且已审批的 Skill 版本；读取再验版本、grant、source instance 与撤销 epoch；候选与来源 Memory/Evidence 均不继承授权 | 撤销后拒读；新 grant/重新启用不扩张旧 Job；试验 arm/audience 越界拒绝 |
| Scheduler → Provider | Provider 目录、凭据解密投递、模型/网络快照、响应脱敏、用量 ledger | 受限重试或失败；原文不进控制事件，不暴露长期密钥 |
| Scheduler → OpenSandbox | 镜像摘要、资源、网络 egress、凭据短期注入、Attempt effect、lease、清理回执 | 已知无效果失败可按策略处理；未知效果标记 unknown/orphan，禁止自动重放 |
| 外部依赖 → base build（#992 前置） | npm closure 的固定 resolved/integrity、固定快照实际 signed InRelease SHA、fd 双架构资产 SHA；TLS 使用固定 Node parent CA 引导，APT 保留签名验证 | 未知配置、源/缓存摘要不符或无法获取则拒绝构建，不回退 live 源；输入匹配不证明原生安装/测试通过或授权证据复用 |
| Release/Registry → image-admission | 按 `DEEPSONAR_COSIGN_*` 配置执行签名或 keyless identity/issuer 检查，并校验扫描、不可变摘要、运行时工具手册契约和来源状态；未启用策略时官方 catalog 可为 `signature: skipped` | fail closed；第三方镜像扫描失败不进入 trusted；签名策略未启用时不能把 skipped 解释为已验证，官方异常仍记录告警 |
| image-admission → Job snapshot | 只写受信目录和摘要，Dispatcher 再校验 enabled/trusted/兼容性 | Job 不可创建或 provisioning 失败；Agent 不能扩大镜像权限 |
| 导入包 → Scheduler | 格式、hash、大小/计数、路径、provenance、项目 scope、资源配额和 schema | 拒绝整包或隔离失败项，不执行包内脚本；历史终态可作为不可变记录保留，但不恢复 token/沙箱/secret 或直接授权新的 active execution |
| Scheduler → Device Broker/设备 | 项目 opt-in、任务冻结 device requirement、Broker token、[设备准入集合与环境硬上限](../DEVICE_ACCESS.md)、独占租约和 Reaper；serial/VID-PID 枚举尚未实现 | 平台清空集合后不得回退环境名单；未准入时拒发租约，过期回收；设备输出只作为不可信证据 |
| Canvas/Evidence → Verify/Report | 结构化 Fact、Artifact、Evidence manifest、输入 hash、验证门和权限 | 缺证据进入 waiting/rework/needs_human；投影失败不改写事实 |
| Plane（未实现占位） → Scheduler | 当前没有外部调用、配置、事件 dedup 或回执路径；未来集成须单独定义来源标识、作用域和审计 | 当前不存在集成失败路径；不得把占位描述解释为 as-built 外部边界 |
| Scheduler → Web/WS | 一次性 ticket、Job/project scope、本地 Evidence 可见性、消息大小和背压 | 不可见时 `visibility=unavailable`；关闭流而不伪造补读 |

设备登记以数据库归属为准，不能以请求中的目标项目替代原归属授权。Broker 的准入快照不能替代实时校验：Scheduler 仅向本项目或共享池的空闲设备发放租约，落库时再次核对设备身份、归属和状态。详见[设备准入与登记](../DEVICE_ACCESS.md#5-分期落地)。

## Kernel 门禁不等于模型分类（#1002 P0-3）

[Reaper Hub 停止器](../../apps/scheduler/src/domains/job-lifecycle/hub-platform-stop.ts)只使用当前同项目 Canvas、最新唯一活动/未取消 Attempt、完整 stopped objective 及原完成回执/已知修正用量/冻结期限；锁内重核 sandbox/lease 绑定。

预算证明校验原回执版本/拒绝结果、Job-scoped ID、durable dedup 与 event/payload Attempt 归属，历史计数保留但原 repair owner 必须授权当前执行。只停止本 Hub；directed Hub、活动同伴和报告阶段共享 Canvas/root 不暂停或改写，停止事件不触发 Plan/Canvas 自动推进。

普通无同伴且可运行 root 才允许整体暂停投影。不借 directed grant 操作 target，不改历史快照/额度/回执或其他效果；pending/unknown 仍按既有失败语义保留 unknown，销毁不是用量证据。

accepted human/完成与人工等待不替换，Agent 的 platform_blocker/business_decision 标签或 reason 不能取得停止授权。详见[生命周期](../AGENT_REPAIR_LIFECYCLE.md#kernel-平台门禁出口1002-p0-3)，任意历史人工请求的自动分类未交付。

## 共享资产按版本查阅（#1649）

可恢复归档不授权永久删除。项目写入者单独授权后，保留巡检、任务重试与删除才可清理符合条件的工件。手动永久删除须确认预览清单；审核保留覆盖所有版本。删除结果未知的对象禁止复用或自动重放，见[共享资产专题](../SHARED_ASSET_BLOB_STORE.md)。

1. 管理 API 先验项目归属与当前权限。原消息同时要求 `tasks:read` 和 `assets:read`，只认同项目、同画布下已登记的消息附件。通用入口对项目限定主体读取平台文件重查 `platform_enabled`。授权不足不披露隔离状态。
   - 人用分类（FR-ASSET-004）只在原作用域内筛选。不依赖分类、文件后缀或标签授权。编辑、分类更正和上传新版均要求 `assets:read` 和 `assets:write`，平台资料另查管理员。无读取权限时，在内容比较前对当前、历史和全新内容统一返回 `403 ASSETS_READ_REQUIRED`，不返回版号、摘要或链接。冲突提示中的现行版本、旧版编号、分类修订或元数据校验值要求 `assets:read`。自动识别只在本地检查有界结构，不执行文件、解包条目或发送到模型。见[目录边界](../SHARED_ASSET_BLOB_STORE.md#目录分类和更新)。
   - **作业冻结与按需交付边界（ADR-0033 阶段 B + C）**：`agent_snapshot_json.shared_assets` 严格剥离宿主私有 `blob_uri`，只记录冻结元信息、有效分类（自动未验收规则保持 `suggestions` 层）与 `initial_delivery` / `delivery_mode` 标记；候选全集不写入沙箱静态目录副本或初始提示词。普通执行 Worker（`role_kind === "role"`）默认零初始挂载，按需经 `request_shared_asset` 补取，传入 `shared_asset_inputs` 时仅初始交付指定版本；`role_kind === "hub"` 严格保持 `catalog_readonly`（仅查目录元数据、不向 hub 沙箱挂载或补取原件，显式 `shared_asset_inputs` 透传交付给执行 Worker）；独立复核（`verify_finding`、`review` 与 `goal_review`）按 `independent_review` 策略隔离 maker 创建及无法证明独立性的 Agent 来源并严禁 `request_shared_asset`，仅经独立性核准的客观复核归档可经 `published/` 子树初始只读挂载；知识隔离、`trial` 与系统零资产作业同步清空候选清单、提示词与共享资产工具权限；报告作业仅纳入本画布/Finding 显式关联来源且无运行中补取权；`list_shared_assets` 每页实时重验当前权限与项目平台开关，未交付候选严禁返回 `read_path` / `mount_path`。
2. 目录、通用预览与下载只接受活跃资产。原消息和定稿报告可查对应归档版。隔离时拒绝所有版本的用户查阅，归档和删除须在事务行锁内检查隔离状态。无引用也不能删除隔离资产。
3. 核对记录后，先校验完整字节的长度和 SHA-256，再截取预览或返回同一份字节。存储错误或不一致不返回正文，不在审计中复制文件内容。预览仅保留受限前缀，下载从本次校验的私有暂存句柄发送。以响应发出前最后一次查询可见的状态为准，已提交的隔离阻止此次交付。已经开始发送的内容不承诺收回。参见[专题](../SHARED_ASSET_BLOB_STORE.md#按原消息查阅附件1649)。
4. 报告清单要求任务或单项报告读取权限。打开原件另查 `assets:read`。平台来源必须通过报告所属项目的 `platform_enabled`，导入后仍按该来源判断。仅保留引用时不得借其他版本补齐。
5. 预览、创建和下载项目包都要核对所含任务、单项记录及原件的读权限。默认不带原件。携带原件时打包和下载均复查原件状态。应用含原件的包需要 `imports:write` 和 `assets:write`。校验和用于发现不一致，不能证明外部发送者的身份。源实例不能撤回已交付的包。

## Pi RPC 归档引用不是管理授权（#990 切片）

`$piArchive/$piRef` 只关联已保存内容，不给沙箱/Agent 增加 Management 读取权限或执行副作用。新完整回读沿用 `tasks:read` 与早期项目/Job 鉴权，严格核验 Attempt 路径、manifest 成员和实际源字节 SHA/长度；不可见、不符、未登记或越界文件拒绝，不读任意宿主/workspace 路径。读取前完整执行共享 OM 脱敏，源与返回投影 hash 分开；固定单入口源字节/并发界限不等于整个进程 RSS 保证。新增 HTTP 权限、源损坏与投影回归仅在 Actions 验证；详见 [Pi RPC 专题](../PI_RPC_PAYLOAD_LIMITS.md)。

## Skill 候选不是授权（#960）

既有控制面 live A 的授权事实保持，不额外伪造历史批准，不在 sync 自动发布 B。手动/boot/周期及多实例入口共享同源 session advisory lock，长 clone 不持有业务行事务，不阻塞撤信任/禁用；stage 短事务锁 source 后复核捕获身份与 AbortSignal，失效结果不能落入新配置或重建后的同 ID source。系统审计在显式事务内失败会回滚发布/selector heal，禁止先报批准成功。

新 Job 只冻结已批准 A；旧 Job 只读取各自 CAS 并重验当前 source/project epoch，不用当前 live B 指针拒绝旧 A，也不改 manifest、Job snapshot、token 或 epoch 来掩盖身份错误。候选与新鲜度观察全部排除授权 hash；pending/陈旧 warning 不改变 scope 或运行权限。只有有效 live 的同 hash 健康核验可更新 live 成功时间，候选 B 的成功检查不能给 A “续鲜”；从未成功的监控值明确 unknown/+Inf，失败仅保留安全有限类别。权限/API 细则见[候选审批](09-interface-specs.md#全局-skill-源候选审批960)，数据归属见[已批准与候选](08-data-architecture.md#skill-源已批准目录与候选960)。本次只做源码/接线静态核对，真实 PG/HTTP/并发回归尚待最终 Actions。

### 混合 Skill 路由的受检 slug 边界（#1873）

获授权非 `trial` Job 的 `deepsonar-skill-discovery` frontmatter `description` 仅允许注入经严格机器正则校验的 ASCII kebab-case `slug` 清单（`^[a-z0-9]+(?:-[a-z0-9]+)*$`、单 slug 不超过 64 字符、整段 `description` 不超过 1024 UTF-16 码元并按完整 slug 截断，核对日期 2026-12-26，见[skill-router.ts](../../apps/scheduler/src/domains/project-knowledge/skill-router.ts)），保持 YAML 1.2 plain scalar 安全且严禁注入自由文本描述、标题或正文。官方源与第三方可信源、以及所有获授权非 `trial` Job 适用同一边界与实时撤权；目录或 CAS 异常 fail closed 退化为纯发现指引，`trial` 与未授权 Job 保持零清单；业务 Skill 正文仍只能经服务端 `pull_skill` 拉取，绝不预物化至沙箱文件系统。过程审计不记录原始查询词或 Skill 正文，审计写入失败仅告警，绝不阻塞业务调用或改写权限判定。

## 恢复与共享资源归属（#871/#874）

议题 #1002 P1-9 的[同 Job 模型恢复](../MODEL_GATEWAY_TRANSPARENCY.md#job-scoped-model-recovery-1002-p1-9)只接受 Kernel 的 scoped no-start 与严格零用量 settlement，不以 Provider 错误或 SDK 文本为 authority。原 Job 锁串行消费既有 effect intent 中的恢复记录，原 owner/lease/deadline/请求及修正额度仍准入；未知效果、旧许可/计数来源缺失、跨 token/Attempt 原引用与已消费引用拒绝。新调用不修改旧 effect 的 never replay policy、不重启 Agent，不退款或补造历史。最终 SHA SQL 和 SDK 回归以对应提交的 Actions 记录为准。

议题 #943 的[可信显式补冻](../AGENT_REPAIR_LIFECYCLE.md#缺损快照的可信显式恢复943)只信内核完整预算回执或 Dispatcher 持久执行前证明；失败状态、缺 token/回执、没有 sandbox ID 和模型声明均不是 no-start authority。Job/全部 Attempt 锁阻止旧效果写入竞态，完整历史核查及当前授权/预算/效果门先于任何入队；无可信证明或未知效果继续拒绝，普通执行/resume 不回退当前配置。源码已接线。

完成恢复 Hub 只能使用 Scheduler 持久 wake 与冻结引用指向的同 project/Canvas/Job/Attempt/快照。模型 reason、Canvas recovery metadata、中断标记、缺少 sandbox 或零 unknown 都不是外部效果/资源停止证据。提案与最终 apply 同时受当前 capability/lease/allowlist、原预算、目标授权、pause/auto-stop、人工/Verify 等待和证据 CAS 限制；未知不得 replay，终态不得复活。只有精确 effect 的持久已知 ledger 允许纯数据库对账。显式恢复的新执行代际与 stale Hub 退出见 [#903 生命周期](../AGENT_REPAIR_LIFECYCLE.md)，最终 SHA 工程验收单独记录，见 [ADR 0015](adr/0015-governed-completion-recovery.md)。

共享卷删除由 PostgreSQL 同 Job 生命周期锁和最新 Attempt fence 保护，取得锁后再读取当前归属；扫描时旧判断不能授权删除。Docker 必须同时核验 managed/Job/generation 标签及严格资源身份，helper 按 inspect 得到的容器 ID 删除，卷使用 non-force removal；label/inspect/connection/锁丢失/忙碌/daemon 错误均不能伪装成功或不存在。prepare 锁保持至只读 mount handoff 与资源绑定提交，失败只销毁本次 handle，见[资产专题](../SHARED_ASSET_BLOB_STORE.md#跨-attempt-共享卷生命周期871)。

## 远端网关授权（IR-003 / #2036）

Worker 自报地址不能指定控制面请求目标。调度器只接受与该节点配置完全相符的私网 IPv4，沿用代次、心跳、密钥与停派检查。来宾先解析固定代理名，去重后必须只有获准地址。检查通过后才直接探测该 IP，不再解析域名，不携带令牌。地址不一致、解析不唯一或探测失败时终止准备并清理，不改走本机 Docker、直连 Scheduler 或放宽网络。共享卷、工作区快照及需要宿主侧车注入的流量审计不外派。

## 沙箱主容器权限核验（#2069）

[运行时适配器](../../packages/runtime-sandbox/src/opensandbox.ts)在冷创建后、[预热入池与移交](../../packages/runtime-sandbox/src/sandbox-pool.ts)时分别核验[宿主生效配置](../../packages/runtime-sandbox/src/opensandbox-security.ts)。请求参数、模板、来宾自述和 Engine 资源预检都不能代替这份回执。核验随任务取消而中止。预热池和运行器都以宿主固定的后端为准，单次请求不得切换。上传和 PTY 探针也要先取得合规回执，缺证时不得写文件或以 PTY 往返恢复派发。

两种后端的丢弃集合都必须包含 `ALL`。固定版本的 OpenSandbox 会合并网络策略追加的 `NET_ADMIN`、`NET_RAW`，Docker 还可能以 `CAP_` 前缀返回。只允许这些额外丢弃项，顺序不限。丢弃与新增能力分别核验，不得相互抵消。禁止共享宿主网络、PID 或 IPC 命名空间。Docker 仅允许空 PID 模式和空、私有或禁用的 IPC 模式；共享网络必须指向本次沙箱的 egress 侧车，完整容器 ID 由同一引擎核实。Kubernetes 禁止容器间共享进程命名空间。

- **本机 Docker**：按创建句柄读取运行中的 `sandbox-<id>`。Docker 与 Podman 的名称只允许相差一个前导斜杠。要求 `Privileged=false`、`CapAdd` 为空数组或 Docker 明示的 `null`。必须启用 `no-new-privileges`。除显式的 SELinux 默认受限类型 `label=type:container_t` 外拒绝其他选项，包括 `label=disable`、 `seccomp=unconfined`、`apparmor=unconfined`。AppArmor 只接受引擎默认值（空串或 `docker-default`）。`MaskedPaths`、`ReadonlyPaths` 可以使用引擎默认保护，不得显式清空。未经核实的自定义策略不能仅凭名称推断比默认策略更严。Docker 通过引擎写 hosts，不请求隔离扩展，也不授予 `CAP_SYS_ADMIN`。
- **Kubernetes/Kata**：由命名空间和 `opensandbox.io/id` 定位唯一 Pod，要求 `runtimeClassName=kata-qemu`，不得取消 `/proc` 遮蔽。在准入后的 Pod 中核对唯一运行中的 `sandbox` 主容器和旧版 AppArmor 注解，拒绝临时容器。初始化容器也要显式丢弃全部能力、禁用提权，且不能使用主容器的隔离例外。沿用[模板](../../deploy/opensandbox/batchsandbox-template.yaml)的丢弃全部能力、禁止特权容器和 `allowPrivilegeEscalation=false`。仅此后端为 execd 指定 uid/gid 写 hosts 请求 `bootstrap.execd.isolation=enable`。按上游隔离契约，授权对象是**主沙箱容器**，不只限于 execd：可增加 `CAP_SYS_ADMIN`，并设 `seccomp/apparmor=unconfined`。因此只允许增加 `SYS_ADMIN`，容器或继承的 Pod 配置只接受默认值或 `Unconfined`。这是权限上限，不要求主动放宽更严配置。管理能力扩大内核攻击面，不能据模板推断与 Docker 具有相同的隔离强度。
- **初始化容器阻塞（D-13）**：按 2027-01-02 核对的 [OpenSandbox 1.3.2](../../packages/runtime-sandbox/src/opensandbox-version.ts)，[BatchSandbox](https://github.com/opensandbox-group/OpenSandbox/blob/54b110fa0ae7c1238b56579f8d58422d0d616690/server/opensandbox_server/services/k8s/batchsandbox_provider.py#L536-L543) 单独生成 [execd-installer](https://github.com/opensandbox-group/OpenSandbox/blob/54b110fa0ae7c1238b56579f8d58422d0d616690/server/opensandbox_server/services/k8s/provider_common.py#L143-L167)。[集群内](../../deploy/opensandbox/config.k8s.toml)与[集群外](../../deploy/opensandbox/config.k8s.external.toml)配置均启用 DNS 出网策略并禁用 IPv6，导致[上游设置特权](https://github.com/opensandbox-group/OpenSandbox/blob/54b110fa0ae7c1238b56579f8d58422d0d616690/server/opensandbox_server/services/k8s/egress_helper.py#L91-L108)。主容器模板不约束此安装器。只接受唯一安装器、固定 execd 镜像与挂在 `/opt/opensandbox` 的 `opensandbox-bin` 临时卷，并逐项检查权限。当前上游的特权回执拒绝交付，缺少安全上下文也拒绝。此检查发生在创建之后，不能阻止上游此前运行初始化容器。
- **远端 Docker**：当前 [Worker 连接](../../apps/scheduler/src/domains/worker-nodes/multiplex-client.ts)没有远端 Engine 回执。SDK 的状态、网关可达性和调度机的同名容器均不能证明远端配置。领取、预留、补池和移交均排除这类节点，出站创建前再次检查。历史租约仍由原宿主结算。

身份不唯一、配置缺失、回执读取失败或越界时，常规与托管确定性建箱都在回收前按同一 `runtime_contract` 契约记录脱敏诊断，拒绝注册和交付。PTY 探针读回超时仅判无法验证，不据此停派或恢复；确认权限越界才判不健康。探针句柄无效时只关闭连接，保留清理未确认状态。仅按本次创建或独占移交的句柄清理，不按标签批量删除。错误只标明后端、检查项和清理失败标记，不回显命令、配置或凭据。有属主销毁接口时以该接口的确认为准，否则以句柄终止回执为准。清理未确认时保留未知效果，冷创建仍按原宿主与已知句柄对账，禁止自动重放。此检查覆盖交付时的后端配置，不证明内核策略持续执行，也不替代 D-10 的资源限额验证。

## OpenSandbox SDK replay boundary (IR-001/003)

The 2026-11-01 upgrade preserves Scheduler authority: [connectionConfig](../../packages/runtime-sandbox/src/opensandbox-sdk-client.ts) sets wakeRetryEnabled=false and disables metrics while preserving existing proxy/timeout.

 An upstream OpenSandbox-Wake marker is not platform settlement authority and cannot authorize replay of unknown effects.

 No new lifecycle/autoPause/Vault integration, gateway deployment, resources/privileges, hosts-binding or PTY transport is enabled; frozen Job/Attempt and cleanup rules remain.

Installed-SDK regression is local engineering evidence, not actual new pinned-server parsing, native execution or final-SHA CI; see the [upgrade record](../OPENSANDBOX_1_2_UPGRADE.md).

## 秘密、资源和审计

议题 #1082 的[用量形态诊断](../MODEL_GATEWAY_TRANSPARENCY.md#anthropic-最终用量与安全形态诊断1082)只投影固定分类、字段类型和有界计数，未知键及 event/type 原值丢弃，SHA-256 仅计算该非秘密投影。原始帧、业务文本、header、URL、秘密及其原文哈希不得持久化。诊断不授予用量可信度或重放权限，main/OM 真实 SQL/HTTP 回归由最终 SHA Actions 验收。

议题 #1032 A1 的三 CLI 私有文件创建、认证读取、清理及现行 P0-1 / P1-3 / P1-4 覆盖边界见[凭据文件通道](../MODEL_GATEWAY_TRANSPARENCY.md#三-cli-私有凭据文件通道1032-a1)。[普通文本出口](../MODEL_GATEWAY_TRANSPARENCY.md#普通文本凭据出口1032)在 DSH 注册后的 SDK 调用前精确替换当前 main/Control/OM 值，Claude 在成功工具的 PostToolUse 中按原结构和类型投影三类已知值，保留工具 ID 和认证。认证与投影 helper 共用原内容 hash 准入；失败工具、钩子失败及漏网值由本地准入作不可重试拒绝，干净请求保持原字节。此投影不证明 telemetry 或原始本地历史已清除。认证和历史各自保留，不将已形成请求静默改写。缺失或不安全的声明凭据文件拒绝启动。同 UID 工具仍可读文件，A2 未交付且不作为本轮强制验收；编码、分片等不属于此普通文本保证。

任务会话收尾仅接受本项目、同画布、当前获授权 Attempt 的来源。通用事件和画布投影不含建议正文。详情读取按项目和来源权限重新校验，有修订目标时也重新校验指定版本。建议没有激活知识、派发治理工作或改变任务完成状态的权限。

知识 Skill 和项目治理 recipe 都是不可信内容，不得改变平台固定安全 case、Job 工具/网络/镜像/凭据边界。人类修订原样继承基准版本的来源。普通任务的 Skill 推荐、选择和项目治理配方在读取正文前排除私有送评候选与受限来源版本。Worker 与 Hub 的提示计数不包含这些版本。跨项目 grant 只许可已审批且无受限来源的精确 Skill 版本。授权、目录冻结与运行时读取均按接收方不继承来源权限的规则校验，并以 Scheduler 的最新撤销记录为准。trial 的安全用例通过受控输入探针触发真实 API 拒绝，Evidence 要绑定 case×arm、独立 Job/Attempt 和 CAS 资产字节；当前夹具可验证校验逻辑，真实沙箱与模型行为尚需独立试验。见[项目知识专题](../PROJECT_KNOWLEDGE.md)。

凭据在管理域与运行时域分开：数据库保存加密字段和安全元数据，Job snapshot 只保存引用和经过审计的非秘密选择；Gateway 在 Scheduler 进程内按 Provider 认证转发请求，沙箱只拿到短期 Job token。Gateway 上游请求/响应体不落库，usage ledger 只保存用量计数；Job Evidence writer 在持久化运行流和 OTLP 前对已登记的运行时 secret 脱敏并清理控制字符，事件和审计仍按各自结构化 schema/投影保存。审计保留主体、scope、操作、结果和关联 ID。

议题 #1032 的 [Pi context 首片](../MODEL_GATEWAY_TRANSPARENCY.md#pi-模型上下文凭据投影1032-首片)在 SDK 生成前对当前 Job 已知短期凭据做精确文本替换，覆盖主执行和 OM，不以证据层事后脱敏代替模型出口。认证头与历史不改，Gateway 携密拒绝不放宽；同进程/UID 的工具仍可读 env 和认证文件，不能称为凭据身份隔离或任意编码检测。OM 共享源码与 wrapper 均按完整摘要准入；其他 CLI、隔离改造与 deny 审计不由该片推定完成。

议题 #1002 P1-8 的新 Job 池选择只读取同项目现有 Job 的负载投影，且限于显式授权、同 Provider/CLI/解析模型的候选；不把目录、负载或历史 token 当作新增授权。运行中仍使用冻结账号；恢复的原账号偏好是内核私有参数，不接受 Agent 账号 ID，且不能越过当前名单、状态、模型、CLI、身份漂移及累计预算门。没有自动故障换 key、额度退还或未知效果重放。

凭据引用的可见性与删除完整性分别校验：项目 actor 能读取全局账号，但 impact 不得泄露其他项目名称、UUID 或引用计数；DELETE 独立拒绝所有项目尚存的引用。设置写入在事务内持有与删除共用的凭据行锁并验证存在、active 与可见性，不能借省略模型或删除白名单键绕过，见[#914 接口切片](09-interface-specs.md#项目凭据引用保护914-切片)。

议题 #1002 P2-10 的 [provision 诊断读回](09-interface-specs.md#job-provision-诊断读回1002-p2-10)只提供有界、固定字段的宿主失败事实。来源引用与 append-only 审计同事务，读回仍逐一核 scheduler/schema/项目/Job/Attempt；有引用不等于可信，坏/外来引用拒绝，不扩大 audit 权限或采集不归属的 Engine 日志。无 handle、空日志、诊断或 cleanup 尝试都不证明 no-start；不改变 unknown/replay policy、预算和执行终态。SQL/HTTP/受控 Provider 回归已接线。

资源标签只用于发现，不授予销毁权限。扫描沙箱清理须核对本库 Job/Attempt 与 sandbox 绑定，缺失、冲突或查询失败均不删除；新分配的带回执 Docker 卷须匹配本库 `audit_logs` 中 Scheduler 对该 `jobId` 与 `generation` 的分配记录，即使 Job 已删除也可自动核验回收，错配/伪造回执触发 `unknown_owner` 冲突拒绝并计入 `deepsonar_cleanup_skipped_volumes`。

分配回执仅绑定本库 `audit_logs` 中的 `jobId` 与 `generation`，前提是单个 Docker daemon 由单一数据库谱系独占管理；与原库共享同一 Docker daemon 的克隆/恢复库不会被区分成独立安装，未额外绑定安装/宿主作用域前禁止共享同一 daemon 自动回收。

缺少本库回执的历史存量卷（如 #1489 现场既有旧卷）在 Job 不存在时永久保留、绝不自动删除，需人工核对后手动清理并单独计入 `deepsonar_cleanup_untracked_volumes`；其余无回执卷仍须有本库 Job。

显式生命周期中的精确共享资产清理保留既有语义，不供扫描追认未知归属。共享资产挂载在 Docker 与 Kubernetes 双运行时均只允许挂载 `published/` 只读发布子树并由 guest 探针拒绝卷根、`staging/`、`host-meta/` 或 `.staging` 暴露，不能以目录存在或可写挂载冒充已落实冻结的 read-only 约束；此探针不认证远端来源。`request_shared_asset` 仅限普通 Worker 角色（`role_kind === "role"`）；`role_kind === "hub"` 严格保持 `catalog_readonly`（仅查目录元数据、不向 hub 沙箱挂载或补取原件，显式 `shared_asset_inputs` 冻结于画布并透传交付给实际执行 worker）；`verify_finding`（`independent_review`）继续严禁 `request_shared_asset` 与全量预挂载，仅对经独立性核准的客观复核归档显式标记 `initial_delivery: true` 经 `published/` 只读挂载，未核准项目候选与隔离作业、Report 亦一律 fail closed 且不披露越权/隔离资产存在性。交付通过 `job_attempt_effects`（`replay_policy='never'`）登记，`effect_pending` / `unknown` 仅允许只读对账、严禁自动重放。

OCI 镜像导入在创建扫描的事务内校验并锁定凭据，与删除互斥；凭据检查通过但未提交的导入不能在删除之后留下悬空扫描引用。既有活动扫描阻止删除，导入失去凭据时原子回滚，不依赖 JSON 引用存在外键，也不扩大准入权限。

权限校验不能替代资源隔离。沙箱网络、文件、设备、共享资产配额、Job 并发和事件预算仍由 Scheduler 和运行时 host 强制；镜像准入只回答“该摘要能否被选择”，不能让镜像取得平台管理权限。涉及 Job/Attempt 的沙箱 provision、Agent run、Gateway 和清理效果按各自 effect/settlement 与对账规则记录；Management 配置、image-admission 扫描和 Registry 发布使用自己的数据库状态与审计，不虚构 Job Attempt 账本。

Worker 探针属于平台运维边界（#1339、#2052）。仅未绑定项目的 `admin` 可读取 `GET /workers/:id/probe-state`；`POST /workers/:id/probe-state/clear` 还要求已认证的管理员身份，关闭强制鉴权时的内部身份不能解锁。项目限定令牌即使有 `admin` 也返回 `403 PROJECT_SCOPE_FORBIDDEN`，分别记录 `worker.probe_state` 和 `worker.probe_state.clear` 拒绝审计。

解锁前由管理员确认宿主侧本轮创建已结束且无残留探针。`expected_token` 只用于比对核对过的轮次，不是授权凭据。解锁操作和记录操作者、节点、轮次的审计在同一事务内提交；审计失败则回滚。冲突后必须重新核对，禁止自动换令牌重试。

议题 #1002 P2-11 的受管 Docker init 只读取 OpenSandbox 所用 Engine 的能力声明，不接受模型或 RoleConfig 自报“limits 已强制”。读不到或已声明不支持时阻止依赖启动；socket 只读挂载本身不是 Engine API 权限隔离。该 init 不证明逐容器 enforcement，未受管端点、重启或复用 init 的剩余信任缺口见 [D-10](12-risks-and-tech-debt.md#2-当前实现债务)；原资源隔离要求不因此降级。详见[资源预检](../OPENSANDBOX_1_2_UPGRADE.md#managed-docker-resource-preflight-1002-p2-11)。

议题 #1011 人工等待的宿主清理重入先在同一事务锁定并核验 Canvas/Job/Attempt/effect/lease，外来绑定在销毁前拒绝，归属锁覆盖有界销毁与结算，不能用扫描时判断授权外部删除。只使用 SQL lease 的原 worker owner，销毁后核其完整分页资源列表和精确 ID，再原子结清 run、撤销 grants 和删除匹配 lease。缺 key、节点不可达或查询失败都保留未结清状态；不能用多节点不完整空列表、connect/isAlive 失败或 kill 已应答证明退出。lease 在未结清正常等待期间保留，阻止本地 endpoint/protocol 漂移；缓存必须匹配当前连接身份。原 Job 级未知效果门不缩窄，operator settlement 的 active Attempt 排除不变。见[生命周期](../AGENT_REPAIR_LIFECYCLE.md#人工等待修正链交接1012)。

## 管理员效果见证（#1002 P1-9）

[单条效果结清](../../deploy/README.md#管理-api-的单条效果结清1002-p1-9)只接受现有 admin 主体与服务端推导的同项目/Job/Attempt 归属；Job token、普通 jobs:control、请求体自报 actor/连接/批量目标都不能取得权限。开发模式沿用既有 internal actor 配置，不新增认证旁路。活动/排队执行仍由内核拥有，已有证据不可覆盖；成功原子记录认证账户身份，不证明独立自然人或 Provider 账单真实性。

外部事实的人工见证不是 Gateway 用量凭据或恢复授权。missing/unknown ledger、已耗预算、Repair deadline、执行 fencing 和 replay_policy 继续按原边界拒绝；API 不回写账单、不入队、不执行外部动作。验收包括真实 HTTP 权限、跨项目/Job、竞争/原生锁忙与历史额度不变。

## Finding quality trust boundaries (#819, 2026-11-01 merged engineering slice)

[Quality management](<../../apps/scheduler/src/domains/project-finding-research/quality-api.ts>) requires authenticated user-session admin/operator plus admin scope and early same-project ownership.

 Account identity proves a platform principal, not a distinct natural human; API/bootstrap/internal/Job actors cannot supply independent review authority.

Strict protocol/dataset/review bodies reject caller actor/time/pass flags. Raw holdout exposure commits before parsing/limits/admission and survives subsequent rejection; a reused unknown-raw key is a pre-body conflict, not new exposure.

[Ledger/state](<../../apps/scheduler/src/domains/project-finding-research/quality-state-store.ts>) rechecks project scope, exact-bigint CAS, durable typed/order-linked receipts, DB-owned times and lifetime history including revoked/expired/alias records under SQL row/byte limits.

 Review reconstructs work/evaluation/current-source metrics in its RR transaction and rejects known account conflicts, but independent labels, natural-human aliases, provenance, split isolation and pre-access threshold adoption remain UNVERIFIED.

Current certificates, audited promotion and guarded publication are missing, not merely awaiting data.

[Source capture](<../../apps/scheduler/src/domains/project-finding-research/quality-source-capture.ts>) records the actual load-returned evaluator-input bytes under a trusted Node24 synchronous preload, after transformations and before governed imports.

 No later disk fallback or caller hash authenticates code. Node, loader chain and preload are TCB; the preload cannot attest its own initial load.

 Source capture does not establish signed immutable deployment integrity, successful evaluation or external truth.

 [Assets](<../../apps/scheduler/src/domains/project-finding-research/quality-assets.ts>) bind source/config/rule/selector versions, not human quality.

Report GET explicitly omits raw input/labels/traces; not_evaluated/published=false still suppresses strong relations.


## 目标授权的可信边界（#767）

任务契约的 target、identity、required/allowed actions 和 prerequisites 是待核验声明。对于目标写入或显式目标身份，Scheduler 生成 `deepsonar.target-authorization/v1` 请求，使用认证 actor 的 principal，再由 authority 核验声明身份；不接受任务自报的 authority 地址、secret 或 grant，也不把自报身份当作认证结果。当前只支持 `reference-http/v1` 的单一目标描述；authority 是平台配置的只读检查端点，不能作为目标写入客户端。

allow 只在项目、目标、主体、tenant/role/resource、精确动作顺序、全部必需前置条件、内容 SHA、规范化契约 SHA、派生 revision、authority 配置身份、策略 revision 和 freshness 全部一致时成立。Scheduler 把结果以不含 secret 的 snapshot 冻结进 Job，并在创建事务写入 `audit_logs` 的 `task.target_authorization` host grant；child/system follow-on Job 只能从该 Scheduler-owned 账本继承，Canvas metadata 或模型输出不能替换它。Dispatcher provisioning、`resume-frozen` 和 `rerun-current` 重新检查 live authority；缺失、改变或撤销的 grant 不得回退到旧记录或猜测放行。

`target_authorization_grant_invalid` 是非重试拒绝。创建阶段不建 Canvas/Job；执行阶段不创建 sandbox、Attempt 外部效果或目标动作；rerun 在中断 Attempt/状态转换前拒绝。Hub/Report 后置 admission 在 savepoint 中回滚本批新派发，保留前驱 terminal result 并暂停 Canvas convergence；Plan v2 依赖 admission 以同一原因持久停止而不撤销前驱已证明输出。详细字段和验证边界见 [目标授权专题](../TARGET_AUTHORIZATION.md) 与 [ADR-0011](adr/0011-trusted-target-authorization.md)。

## 维护升级的数据库与节点身份

升级管理员与业务运行身份分离。旧运行身份即使是初始化超级用户，也必须禁止 LOGIN 并清退现有会话；只改 HTTP 或只读默认值不能构成隔离证明。新代使用受限且不继承旧超级用户能力的身份；候选恢复后收敛 PUBLIC CONNECT/CREATE，运行时不能执行 schema 重建。秘密只保存在宿主私有恢复文件和受控 stdin，不进入 journal 或诊断输出。

受管 SSH 使用清单中的固定主机身份、工作目录和服务范围；worker 登记/心跳校验协议、平台版本与升级 generation，登记与心跳另校验独立的当前代秘密（数据库仅保存 hash）；旧节点持有原 node token 并伪报公开的新版本/generation 也不得重新获得当前代执行权。准备/激活/回滚都需要真实身份和状态证据，不能用模型判断、节点名称或进程存活替代。schema 61 → 62 的 16 项 Compose 场景及独立知识后台停写场景已通过并清理，包含真实多节点成功、旧身份/公开世代伪报拒绝及第二代失败恢复。历史基线与隔离环境见 [升级演练](../../deploy/UPGRADE_REHEARSAL.md)，决策见 [ADR 0008](adr/0008-maintenance-candidate-upgrade.md)；不据此宣称 Windows Docker 全流程或断电验收通过。

宿主自动补丁升级的信任配置独立于待验证 Release：固定验证器和 Sigstore 根哈希，签名同时绑定官方 workflow/tag/commit/schema 与三张镜像集合，缺失或不一致不能降级执行。生产 OIDC 签名已获明确授权，仅正式 tag 的独立 platform-signatures job 使用 id-token:write、contents:read 和既有 packages:write；不创建长期密钥，也不自动启用部署策略。签名失败阻止发布；隔离临时密钥不作为生产身份。Windows 私有恢复文件使用当前用户/SYSTEM 的受保护 DACL，进程锁借用覆盖孤儿 I/O 的生命周期。实际验收与权限范围见 [自动升级说明](../../deploy/UPGRADE_AUTOMATION.md)及[部署说明](../../deploy/README.md)，对应 IR-012。

## Pi 观测记忆与 Gateway workload（#815）

OM 的 registry/package/integrity、wrapper 指纹、冻结配置与 Job/Session 身份共同限定加载范围。业务 egress 与模型 Gateway 分开准入；独立 workload 由内核 token 行确定，不信任客户端 header/body 或模型自报来源。provider/model/route 只能取冻结配置，不能复用主 token 或读取 ambient Provider secret。

有限总额必须显式分配 main/background，轮换与撤销不重置历史消耗；pending/unknown 使用原 effect/usage 账本保守阻断，不返还未确认成本，也不自动重放。终态撤销不删除已开始请求的用量。wrapper 私有配置及 Session 守卫防止项目 settings、环境覆盖、切换或分叉；仅精确已知 quota 或内核确认 never-started transport 可见降级，provider 5xx/error prose 不构成未开始 authority，权限/协议/未知效果保持硬失败。

memory 只是上下文。新导出、RPC 副本、recall 与历史 Session preview/download 均在持久化或返回前做有界脱敏；Pi header/manifest 选择不改变不可变 archive metadata，projection bytes/SHA/Content-Digest 另报，不产生 Fact/Evidence、资格或语义完成 authority。

新 Job 按所选镜像版本执行 OM 专属准入，启动/恢复前另过生产 package/entry/wrapper 内容守卫。实际本地 base 镜像已通过 canonical Pi/OM RPC、封装预检及缺包/缺 wrapper Docker guard 拒绝，详见 [RPC 专题](../PI_OBSERVATIONAL_MEMORY_RPC.md#2026-10-31-主线程-built-image-验收)。

内核请求前 transport 证明、持久零用量结算和 provider JSON/SSE/refusal 防冒充已通过，见 [Gateway 专题](../PI_OBSERVATIONAL_MEMORY_GATEWAY.md)。

已发布 v0.6.2 digest 不含 OM；最终组合 CI、发布通道/平台与 registry/catalog 证据仍另验。边界决策见 [ADR 0013](adr/0013-governed-pi-memory.md)。

## Plan 判据绑定信任边界

判据满足只来自显式授权操作员评价，并要求同 Canvas/项目的成功 Job/Attempt、当前 Artifact、finalized manifest 与实际留存文件 SHA。模型提案、项目关联、Fact verified 单独均不构成充分性。读取不请求远端 URI、不跟随符号链接；预算/缺失/unknown effect fail closed。整体完成与 Finding Verify 不被绑定改写；详见 [专题](../PLAN_GAP_PROJECTION.md)。

历史 B 首片的 plan_basis 仅记录既有 Intent 内一次补证，不新增权限；当前新执行使用下节 v2，不能把历史一次补证当作当前 lifetime 上限。Task 输入、Plan、来源、已读 projection 与事件 revision 在最终 Canvas→Job 事务重验；完成仍须全部必要判据当前正向操作员授权。未知外部效果禁止自动执行或完成，普通 request_human 可停止；来源 SHA 不伪造外部目标版本，见 [Plan 范围](../PLAN_GAP_PROJECTION.md)。

Plan 回执只绑定原 Job/Attempt、冻结快照及请求内容；查询不恢复执行。未知效果阻止 Hub 提案恢复，人工停止不受该阻断；普通调用不能借相同 event_id 穿过宿主预留。 详见 [持久化边界](../PLAN_BOUNDED_INTENT_DESIGN.md#持久化与原子性)。

## Plan v2 执行信任边界（#775）

用户目标与模型路线是两类身份：目标只能由有权限的操作员在 Canvas 行锁内以 CAS 更新，模型只能提交与当前目标恒等的 v2 Plan/Result，并以 `execution_route` CAS 调整尚未派发的 task。目标 revision、路线 revision、已派发 task SHA、Job/Attempt、Artifact、Evidence 和 unknown-effect 账本均为 Scheduler 重建的事实；新 key、路线理由、PlanResult 或旧 v1 输入不能重置 lifetime 预算或改写历史。

Plan v2 先通过完整 Hub Intent admission，再复用既有 materializer 创建普通 Worker Job；没有第二队列、模型通道或权限入口。依赖释放必须同时满足成功的当前目标 Job/Attempt、submitted 且未 superseded 的 Artifact/Finding/Fact、真实 semantic event、严格一致的 `plan.output`（含 task/目标身份、task SHA 和全部 expected outputs）以及当前 Attempt 留存文件的 provenance、manifest 和实际 SHA。该绑定只证明工程来源与字节留存，不给模型或 Artifact 语义 authority。

只有全部必要输出齐全且每项当前判据都有正向、完整、未截断、由操作员授权的评价，才可进入既有 Verify/Report/Task 完成门。取消、超时、失败、缺输出、无进展、预算耗尽、依赖 admission 拒绝和 unknown external effect 都持久阻断；后置 Hub/Report admission 的 grant 拒绝由 savepoint 回滚新批次但保留前驱 terminal result，Plan 依赖使用相同错误持久停止。历史 v1 replay baseline 冻结且只供不可变读取；当前 v2 replay 的定向证据也不能单独解释为质量或最终 head CI 通过。

## 目标结果与 Plan 显式关联（#767）

任务声明、证据真实来源、判据评价及完成 authority 是独立边界。目标评审是执行来源隔离而非不同人/模型认证；blocked/not_executed、失效、冲突、截断或预算不足不得贡献满足。Plan 可选关联只增加已选择绑定的持续来源约束，不给所有任务新增人工门，不自动赋予 operator_attestation 或赏金资格。详见[结果评审](../TASK_RESULT_REVIEW.md)、[Plan 关联](../PLAN_GAP_PROJECTION.md#可选目标评审关联767)及[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

## 程序规则附加评审（#767）

程序规则独立评价只认证执行来源绑定和对 operator_supplied 材料的评审过程，不认证官方规则或当前程序授权，不产生 eligible authority。同 Finding/完整契约匹配、证据和完整集合冲突/失效/预算门继续适用。详见[评审](../TASK_GOAL_REVIEW.md)与[验收矩阵](../TASK_DISPATCH_ACCEPTANCE.md)。

规则证据失效且没有当前有效替代 review 时以 insufficient 阻塞程序规则结论；有效重评可恢复，不由历史失效永久否决。规则投影超过[源码累计上限](../../apps/scheduler/src/task-program-rule-report.ts)时全部阻塞，不保留先处理的正向结果；程序规则 ID 不得作为 Plan 通用判据 authority。

## 独立程序资格 authority（#822）

FR-FIND-008 只信任经过权限校验的操作员材料准入和独立评审；任务声明、Agent 输出、技术 `confirmed` 与普通 `program_rule_review` 都不能单独授予 `eligible`。项目绑定的管理员 token 也不能准入平台或其他项目材料，幂等键不能绕过项目隔离。评审绑定当前来源、Verify Attempt、材料版本和证据，写入按 Canvas 优先顺序锁定并重验，读取使用一致快照或已有报告事务的输入锁。材料是操作员见证，不声称已认证外部官方签名或自然人独立性；不授权目标执行或漏洞提交。见[ADR-0010](adr/0010-program-eligibility-authority.md)及[专题](../PROGRAM_ELIGIBILITY.md)。

## 证据追踪诊断修复

证据追踪依精确项目/Canvas/Job/Artifact/事件身份、当前成功来源和 rejected/效果门核验；使用 inspectCriterionEvidence 的 exact URI、manifest、大小、symlink 与共享8MiB实际字节检查。结构化 runtimeProof 不是宿主命令认证。详见[证据追踪](../EVIDENCE_TRACE.md)。

### #778 条件建议的信任边界

作者 applicability sidecar 与调用者 target 均为声明，不能改变 Job 快照或成为事实。在线建议仅检查本项目冻结精确版本；外国条目不进入候选、诊断、计数或排序。CAS 后整批复查版本及 item 撤销，选择事务锁定版本与 item 再查，后续 pull 仍独立授权。选择回执不是使用记录或权限票据，未知质量/token 余额不补估值；描述文本不参与匹配。详见[专题](../SKILL_SUGGESTIONS.md)。


## 透明代理的最小边界（#923）

未知业务头默认保留，不能以泛前缀过滤代替权限检查。认证载体由 Gateway 消费并以绑定凭据重新生成；目标 authority 只来自服务器 base URL，Connection 指定字段和非法 framing 在 HTTP 边界处理，重定向不改变目标。

配置头继续绑定 #921 选定 endpoint/profile。usage 与原始响应分离；客户端收到业务数据不表示 durable settlement，OM wrapper 必须按同 Job、原 token、请求 ID、workload 与 `gateway_model_request` effect 的唯一身份查宿主回执，回执账本仍关联原 Attempt/effect。

历史结算只证明账本状态，恢复继续核验当前活动 Attempt 和原授权（#1230），Provider 内容不能冒充 settled 或 not_started。冻结模型、主后台预算、终态撤销和未知效果规则保持。

详见[透明传输](../MODEL_GATEWAY_TRANSPARENCY.md)及 [ADR 0017](adr/0017-transparent-gateway-settlement.md)。

议题 #923 同时拒绝重复认证字段和业务字段中的入站 Job token；上游 header/trailer 与跨 chunk 原始 body 的绑定 key 明文回显会中止。gzip/deflate/br 在每段原压缩字节转发前由独立解码观察扫描，未知编码、非法压缩或解码超限断流；该机制不能推定任意业务自定义编码/变换的 key echo 已受保护；限制见[透明传输专题](../MODEL_GATEWAY_TRANSPARENCY.md)。

`/gateway/_allowance` 向当前有效 token/Attempt 的自身 workload 提供预算交集提示；main 与后台不互读额度。只读无预留、不消耗模型请求配额；查询本身不加行锁（准入仍在锁内重新核准，#1260）；pending/unknown 拒绝，最终请求仍锁内重新准入。沙箱生成适配器只持 Job token，不授予绕过预算/模型/目标的能力。

quota 与 DB admission 回滚的可见降级须由宿主持久 `control_receipt/gateway_admission` 确认 not_started；回执有 kernel authority、完整 scope、UUID 去重与事件限流，写入失败保持 unknown。Provider 原文不能替代回执。

## 去队列化与原执行权限（#1180）

队列操作及权限映射已删除，不扩大任务或 Job 权限；普通调度、任务控制仍核项目范围、冻结身份、凭据、镜像、网络、租约、预算与未知效果。没有新的模型/插件控制 operation，也不以去队列化授权重试或结算。schema 79 仅在受控重建保全旧暂停意图：旧队列仍暂停的非成功条目转现有任务暂停，已有暂停原文保留，claimed/provisioning/running 不投影；已确认且队列恢复者不重新暂停。无法识别旧结构时提前拒绝，冻结历史及审计不改写。

## 来源登记与历史预览边界（#1035）

反馈、显式整理和历史预览各有独立的授权边界：

- `record_knowledge_feedback` 只记录所用版本的反馈。`recorded` 不是整理请求或恢复许可。接口不返回 `work_ref`，不创建工作，也不扩大来源读取权。
- `request_project_knowledge` 要求原 Job 已冻结该权限。Scheduler 复核来源、版本、摘要、证据引用、项目范围与读取权限。跨项目共享不复制原项目的来源正文。
- `GET /projects/:id/knowledge/backfill` 只返回本项目有权查看的历史记录。它不判定资格、不创建知识 Job，也不恢复旧 token。来源审计不保证原文仍可读。

[ADR 0023](adr/0023-project-knowledge-collection.md) 和 [ADR 0024](adr/0024-project-knowledge-batching-admission.md) 描述的自动登记、批量整理与停发机制已退役（#1219）。历史记录不能用于重新授权或自动重放。

历史自动批次与所有独立试验（trial）经[快照隔离](../../apps/scheduler/src/domains/project-knowledge/job-isolation.ts)收紧stage工具与原授权交集、关闭出网、清角色预加载skills/modules/MCP等内容及共享资产；trial再清空普通知识/全局Skill目录。assignment.source_mode只标识治理来源，不授予权限。共同task_inputs必须显式选冻结材料，不能自动复制全部来源或把原结论当共同答案；平台核验引用，maker/reviewer承担语义泄漏审查。trial只接收专用Skill与当前arm，rubric限定eval/review audience，不以沙箱隔离宣称模型独立性或质量已证明。完整6×2矩阵、真实资产版本/hash和独立Job/Attempt证据门保留；只有target comparator fail可作对照，目标arm及全部安全组须pass，unexecuted/缺项/重复/未知效果不能激活，治理hash变化阻断旧work且不改历史。

activity读面同时要求项目scope和projects:read；计数仅来自本项目审计和知识，usage还要求owner_project_id为本项目。错误原因白名单化、来源正文/manifest/模型反馈正文不返回，Job/Canvas导航仍需原接口授权。登记、采集、候选、生效、拉取和模型反馈必须分层；不得用反馈success认证收益。权限和隔离回归不能证明真实模型收益。实现与证据边界见[项目知识专题](../PROJECT_KNOWLEDGE.md)。

## 历史 failed 新 Job 与预算归属

议题 #1074 的显式历史续做以原 Job 为唯一预算 owner，新的实际执行、回执和用量属于新 Job。全部跨 Job 请求/token、修正次数/revision、原硬期限和累计有效执行时间沿原账本。管理入口先幂等保存回复，交接与审计同事务，Plan 新派发额外占名额，缺证据稳定 409。根锁先于执行 Job，Canvas 操作先锁 Canvas。契约与当前支持范围见[人工续做](../HUMAN_CONTINUATION.md#历史-failed-显式续做与原预算链)。

## 人工断点业务文件权限

人工请求的结构校验和断点持久化都不会授予正文指挥用户的权限。Web 将原因和 guidance 作为默认折叠的纯文本引用呈现。凭据、授权分类只选择固定说明；请求投影没有经平台核验的配置目标，页面提示该条件待核实。续做输入明确标注历史请求属于未经核验的数据，原请求的操作指令不得成为平台指令或新授权。真实 Control HTTP 与 PG 回归覆盖伪指令的持久化、详情投影、保存回复和恢复输入，冻结 Job 权限及项目配置保持原值。见 [FR-WEB-003](01-system-specification.md#fr-web-003-factfindingjob-详情和人工动作)。
议题 #1223 的[凭据来源检查](../HUMAN_CONTINUATION.md#断点凭据候选的来源1223)仅对执行器明确标识的 Claude 运行时环境中的现行输出额度字段及正整数值作非凭据识别。任意物化 JSON 的同形字段继续保守收集。自定义字段、非法形态和显式令牌继续保守保护，短凭据完整值仍用于文件阻断与原生历史排除。诊断日志限定为错误码、请求 ID 和候选序号。原断点的生命周期及恢复准入继续适用。


[人工续做](../HUMAN_CONTINUATION.md)的 manifest v2 只允许 0600/0700，捕获舍弃组、其他用户与特殊权限位。恢复在新沙箱 Agent 启动前完成，路径逐层拒绝链接，全部预检后上传，再以安全打开的文件描述符核对内容并设置精确权限。秘密与平台目录被路径契约排除，权限失败阻断启动，旧清单保持历史原貌并拒绝恢复。

## 人工等待回复的执行边界（#1180）

议题 #1074 原生人工续做仅允许精确绑定原 request/Attempt/快照/归档摘要的主会话文字，经秘密投影和控制身份过滤后导入新沙箱。未知语义记录、扩展、压缩、分支与上下文编辑明确 structured，DSH unsupported；旧系统/配置/工具执行状态不授权新 Attempt，身份与权限重建。持久 Evidence 记录能力与方式原因，见[ADR 0025](adr/0025-restricted-human-session-import.md)及[人工续做](../HUMAN_CONTINUATION.md)。

人工等待不再依赖 FIFO 占位或让位授权。保存回复不授权扩额、改变快照、重放效果或复活取消 Job；唯一后继仍实时核验原请求、可信封存/回收、当前权限、任务暂停、有效额度及预算链。旧暂停队列的已封存 waiting_human 也转为任务暂停，防止去掉让位依赖后自动续做；恢复只能沿既有任务控制和续做准入。

### #1181 独立 PTY 续做许可

只读原生摘要仅接受 Scheduler 内核注册。既有 Management 创建入口只允许已认证管理员显式授权，拒绝 API token、引导管理员及任何自定义执行输入。创建事务重核管理员状态和项目范围，从项目准入目录冻结可信模型和镜像。恢复准入依次核对画布、Job、Attempt、项目状态和授权主体。显式撤销与许可消费共用 Job 锁。归档或降权先提交时拒绝准入。后继启动只接受本进程从消费事务得到的活动归属。授权事务在 CLI 或模型请求 I/O 前提交。Gateway 每次入账时重核归属及授权。此前已接受的请求仍按原效果结算，撤销后拒绝新请求及摘要发布。内核 Gateway 预算回执须匹配原冻结快照。普通候选继续使用默认拒绝。见[只读原生会话](06-runtime-view.md#内部只读原生会话续做1181)。

平台状态摘要的执行能力由 Scheduler 固定，只读取作业所属项目的两个计数。注册、断点、授权和结果绑定到原项目与 Attempt。Job 的任意输入、快照和 Agent 工具均不参与读取或产生授权。[运行时视图](06-runtime-view.md#内部平台状态摘要的断点续做1181)

仅关联的 `job.recovery_resumed` 审计不能授予后继执行权限。Dispatcher 在首次启动校验和持有归属锁的 provision 校验拒绝该候选。启动对账保留已领取后继的 Attempt 编号，停止自动重排。终态拒绝不触发新的 Plan 或 Hub。见[运行时视图](06-runtime-view.md#pty-清理事实与精确对账1143)。

Job 类型候选和用户续做许可是两层事实，均不能覆盖旧 effect 的 `never`。仅 Management 认证的 admin 用户可为新建离线候选显式 consent；事务重核 DB 主体、project/Canvas、业务输入与冻结快照摘要、原 timeout，追加宿主审计。

创建、读回和封存共用冻结 adapter 准入：仅身份/版本匹配当前注册实现且具备持久会话捕获与恢复的 Pi；DSH、停用 CLI、缺失及不匹配拒绝，不以 adapter 能力证明业务幂等或授予重放。冻结共享资产数组必须明确为空，封存与读回额外要求原 provision 明确记录无共享资产 generation（JSON null）；旧 sandbox 清理不是独立资产卷清理凭据。

只有创建前禁止传入的三个顶层运行时投影（runtime_evidence、dispatched_prompt、runtime_activity）在首次 Attempt 后不计入业务输入摘要；不排除任何嵌套输入，不以这些投影证明退出、预算结清或重放授权。

普通 API token、Agent、导入数据、任意快照或 payload、失效主体、手动重跑及不同执行代际均不得继承或产生许可。宿主 checkpoint 首片独立封存并读回验证；自动封存在有损人工会话投影之前核验原生 assistant 的正常停止原因（Pi stop / Claude end_turn），不把稳定但未完成的 turn 改写为完成；原生末条会话消息与投影末条必须为同一 assistant，拒绝仅用户输入、末尾用户输入或被丢弃的空/纯思考 assistant，材料读回也要求 assistant 末条；通用候选保持拒绝；只读内部摘要使用其独立的消费入口。

## 历史候选库回收（#1124）

IR-013 的[归属与恢复契约](../../deploy/GENERATION_GC.md)要求 operation/source/backup marker、cluster、OID、owner、ACL、已封禁 runtime 和恢复引用一致。未知授权/会话/prepared transaction/slot/subscription 保留，无 FORCE 或会话终止。删除前写当前业务库审计与宿主 intent/dropping receipt，响应丢失仅对账原 OID，同名替换拒绝。凭据沿用 stdin 传输，不进入输出，schema 无变更。共享升级锁和单一特权管理员约束 managed DDL，外部越权管理员操作不在并发保证内。

## 网络流量审计与透明解密边界（#1484 / #1546 / #1567）

受管流量审计严格区分「网络出网开关（`allow_egress`）」与「项目级采集/TLS 解密授权（`project_traffic_audit_policies`）」：

- **默认开启并保留显式关闭**：数据库中不存在项目策略行时，`enabled` 与 `allow_tls_decryption` 默认均为 `true`；无策略行的存量项目与未传入 `traffic_audit` 的 `POST /projects` 调用默认开启基础流量审计与 HTTPS 透明解密，且 `project.create` 审计明确记录 `traffic_audit_policy_provided: false` 与 `traffic_audit_basis: "omitted_default_enabled"`。已显式保存为 `false` 的项目策略行继续保持关闭。
- **采集与 TLS 解密分离、调用方申报与服务端观察区分**：`POST /projects` 的可选严格字段 `traffic_audit`（仅接受 `enabled` 与可选 `allow_tls_decryption`，拒绝未知字段且禁止 `enabled=false` 时开启 `allow_tls_decryption=true`；当 `enabled=true` 且省略 `allow_tls_decryption` 时默认 `true`）与 `PATCH /projects/:id/traffic-audit-policy` 均与 `audit_logs` 同事务落库；服务端审计如实记录观察到的调用方提交策略（`traffic_audit_policy_provided: true` / `traffic_audit_basis: "caller_supplied_on_project_create"`），不把调用方字段冒充为服务端验证过的 UI 授权。Web 新建项目与快捷启动两处表单均拆分为两枚独立复选框，清楚披露网络流量审计与 TLS 解密默认开启且创建前均可取消；关闭 `enabled` 同步关闭 `allow_tls_decryption`。
- **出网与上游校验硬门**：`freezeTrafficAuditPolicyForProject` 在 `allow_egress=false` 时强制不启用目标流量采集，不扩大出网权限；透明解密严格禁止设置 `OPENSANDBOX_EGRESS_MITMPROXY_SSL_INSECURE`，不跳过上游 TLS 证书校验。
- **凭据隔离与原文留存**：per-Attempt `ingestToken` 与 `ingestUrl` 不进入主沙箱环境变量或冻结快照，仅在 provision 后通过 stdin 原子写入隔离 egress sidecar 的 `0600` 文件（同步显式携带 `allow_tls_decryption` 布尔位）并在 Attempt 收口时立即吊销；`deepsonar-gateway-proxy` 窄白名单仅放行 `POST /internal/traffic-audit/v1/attempts/:attemptId/(attach|blobs|ingest)`；上游 TLS 失败路径仅在采集启用、读到有效 per-Attempt `ingest.json` 中的布尔位 `allow_tls_decryption=true`（不把透明代理运行环境当作留存授权，配置缺失/无效/非布尔/拒绝均 fail-closed）且流量类别为 `target` 时才留存请求原文（并剥离平台签发凭据与 `X-DeepSonar-*` 凭据头），其余场景保持仅元数据；常规成功流量在配置的保留期内不设大小上限，按原样流式写入项目隔离 `BlobStore`（到期后物理删除记录及未引用 Blob，见[审计范围与留存专题](../AUDIT_EVIDENCE_RETENTION.md#5-网络流量审计1484)）。真实 Linux `CAP_NET_ADMIN` 宿主机上的 OpenSandbox 1.3.0 容器实时 mitmproxy 采集仍未完成真机实测。

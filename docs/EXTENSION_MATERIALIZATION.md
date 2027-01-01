# 扩展与工具注册表

> 状态：**as-built（Phase 1，#615）**。记录受控扩展与工具物化注册表契约。

平台登记组件。Scheduler 创建 Job 时冻结组件版本和摘要，执行时只加载快照中的组件。运行阶段默认禁止通过 `npx`、`npm install`、`pip install` 或远程脚本安装组件。加载失败时返回 `component_materialization_failed`。

## 已支持的范围

- 契约：`deepsonar.extension-materialization/v1`（`@deepsonar/shared-types`）
- 目录种子：现有 Pi Extension（如 `pi.extension.pi-web-access`）
- Job 快照字段：`component_materialization_pack`
- 运行时门禁：拒绝 repo skill 的动态 `skills add`

## 组件字段（摘要）

`component_id`、`type`、`source_kind`、`source`、`version`、`digest`、`compatible_agent_clis`、`compatible_image_keys`、`allow_network`、`entry`、`manuals_path`、`runtime_limits`、`security_level`、`maintenance_status`

## pi.extension.pi-web-access

- 类型：`pi_extension` / `image_preinstall`
- 包：`pi-web-access`（版本与 integrity 以 `PI_EXTENSION_REGISTRY` 为准）
- 兼容镜像：`deepsonar-audit`、`deepsonar-kali-minimal`
- 需要出网授权。未授权时发现结果为不可用，提案和执行均拒绝加载。

## 发现与执行（#2071）

Hub 通过 `list_available_agent_clis` 读取本项目 Pi 目录。仅向启用 Pi 的项目返回 `pi_extensions`，其版本、要求、兼容镜像和就绪镜像供 Hub 选择。只有当前允许的镜像与扩展组合才可提案，冻结和执行时重新校验。

执行器核对冻结包、镜像版本、声明集合与注册表，核验失败返回 `component_materialization_failed`。手册从登记内容生成，路径及正文摘要纳入包指纹，随加载文件写入运行工作区。完整快照保留在 Job 中，运行配置页沿用只读 Job 详情展示版本、来源、摘要和需求。准备记录与包指纹匹配才显示已准备加载文件，实际工具调用另计。注册表当前只管理镜像预装 Pi 扩展。

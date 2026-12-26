---
name: kubai-icons
description: 在 DeepSonar 前端引入、查询和规范使用 Kubai Icons（kubai-icons-react），涵盖选型、名称索引查询、父级悬停动效、深浅主题适配与无匹配回退规则。
paths: "apps/web/**"
---

> 状态：**as-built（仓库开发 Skill）**。仅用于 `apps/web` 前端图标开发与选型，不得注入生产 Job。
> 同步日期：2026-12-26

# Kubai Icons 选型与动效规范

> 专属资产边界（`DeepSonarMark.tsx`、`BusinessIcons.tsx`、`CliBadge.tsx`、`nodes.tsx`）、仅允许 `kubai-icons-react`、禁止硬编码脱离主题的 `color` 与在带名称交互控件内传装饰性 `title` 已由 `apps/web/src/kubai-icons-policy.test.ts`（`pnpm ci:unit:web-facts`）通过 TypeScript AST 强制校验。

## 选型与交互规则

1. **查表选型**：按名称与标签检索 `https://icons.kubai.design/data/index.json`（用法见 `https://icons.kubai.design/docs/react/`）；无语义准确匹配时保留原图标并在交付中说明，不得凑合误用。
2. **风格入口**：导航与主操作默认使用分层动效 `kubai-icons-react`；按需使用 `kubai-icons-react/duotone`（16 网格双色）或 `kubai-icons-react/line`（24 网格线条）。
3. **悬停触发**：按钮、链接、选项卡内图标设 `trigger="auto"`，或父容器加 `data-kubai-trigger` 且图标设 `trigger="parent"`；批量列表行内不希望随行触发时加 `data-kubai-still` 或设 `trigger="none"`。

## DeepSonar 语义映射

| 场景 | 含义 | 组件 |
| --- | --- | --- |
| 侧栏主导航 | 态势 / 项目 / 审计 / Agent / 市场 / 镜像 / 设备 | `Radar`、`Folder`、`ActivitySearch`、`Bot`、`Store`、`Layers`、`Smartphone` |
| 项目分区 | 任务 / 账本 / 风险发现 / 数据与配置 / 知识 / 设置 | `Target`、`Receipt`、`ShieldAlert`、`Database`、`BookOpen`、`Settings` |
| 平台治理 | 安全与访问 / 凭据 | `ShieldCheck`、`Key` |
| 任务工作台 | 总览 / 群聊 / 研究地图 / 事实证据 / 任务运行 / 报告 | `LayoutDashboard`、`MessagesSquare`、`Network`、`Clipboard`、`Activity`、`FileText` |
| 通用操作 | 搜索 / 外观 / 用户 / 退出 / 折叠 | `Search`、`Monitor`、`Sun`、`Moon`、`User`、`LogOut`、`ChevronLeft`、`ChevronRight` |
| 通用操作 | 更多 / 组合任务 / 下载 / 导出 / 刷新 / 删除 / 吊销 | `MoreHorizontal`、`GitMerge`、`Download`、`FileDown`、`RotateCw`、`Trash`、`Ban` |
| 优先处理与市场 | 人工待办 / 异常 / 告警 / 工具 / 锁 / 目录 / 通过 | `UserAlert`、`ActivityAlert`、`TriangleAlert`、`Wrench`、`Lock`、`LockOpen`、`Library`、`CircleCheck` |
| 群聊与输入 | 发送 / 成员 / `@` 定向 / 广播 | `Send`、`Users`、`AtSign`、`Radio` |

- **无准确匹配、保留原图标**：无边框关闭 `X`、旋转加载 `CircleNotch`、人工审批 `HandPalm`、上传 `UploadSimple`。

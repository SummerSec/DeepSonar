---
name: kubai-icons
description: 在 DeepSonar 前端引入、查询和规范使用 Kubai Icons（kubai-icons-react），涵盖选型、名称索引查询、父级悬停动效、深浅主题适配与无匹配回退规则。
---

> 状态：**as-built（仓库开发 Skill）**。本 Skill 仅用于 DeepSonar 仓库前端图标开发与规范治理，不注入生产 Job，不授予外部系统权限。
> 同步日期：2026-12-14

# Kubai Icons 图标使用规范

## 适用范围

在 DeepSonar 前端（`apps/web`）新增或更新导航栏、分区标签和主要操作按钮的图标时使用本 Skill。

## 框架包选型

按目标框架安装对应包；DeepSonar Web（React 19 + Vite）统一使用 `kubai-icons-react`：

| 框架 | 包名 / 入口 |
| --- | --- |
| React / Next.js | `kubai-icons-react`（本项目采用） |
| Vue / Nuxt | `kubai-icons-vue` |
| Svelte / SvelteKit | `kubai-icons-svelte` |
| Solid 1.9+ / SolidStart | `kubai-icons-solid` |
| SwiftUI | `https://github.com/kubai087/kubai-icons-swift` |
| 其他 Web / 原生 JS | `kubai-icons` |

安装命令（本项目）：

```bash
pnpm --filter @deepsonar/web add kubai-icons-react
```

## 查表与选型流程

1. 按名称与标签查询官方索引：`https://icons.kubai.design/data/index.json`。
2. 核对属性与主题用法：`https://icons.kubai.design/docs/`（React 用法见 `https://icons.kubai.design/docs/react/`）。
3. 找不到语义准确匹配的图标时，保留原有图标并在交付中列出，不得强行选用语义偏差的图标。

## React 使用规则

- **风格入口**：
  - 默认分层动效：`kubai-icons-react`（导航与主要操作首选）
  - 双色实心（16 网格）：`kubai-icons-react/duotone`
  - 线条风格（24 网格，支持 `strokeWidth`）：`kubai-icons-react/line`
- **尺寸与颜色**：沿用所在控件原有的 `size` 与文字颜色（默认继承 `currentColor`），不硬编码脱离主题的色值。
- **父级悬停触发**：按钮、链接、选项卡内的图标设置 `trigger="auto"`，或在父容器添加 `data-kubai-trigger` 并给图标设置 `trigger="parent"`。批量列表行内不希望随行触发动效的图标，在外层添加 `data-kubai-still` 或设置 `trigger="none"`。
- **无障碍**：文字按钮与导航项中的装饰性图标不传 `title`（自动 `aria-hidden`），由外层按钮或链接提供可访问名称。

## DeepSonar 图标边界与映射

- **不得替换的专属资产**：
  - 品牌标志：`apps/web/src/components/DeepSonarMark.tsx`
  - 画布导出与轮廓测试契约：`apps/web/src/components/BusinessIcons.tsx` 与 `apps/web/src/nodes.tsx`（`apps/web/src/accent-theme.test.ts` 校验 13 个 `BusinessIcons` 导出；ReactFlow 导出依赖内联静态 SVG）
  - CLI 专属图标：`apps/web/src/components/CliBadge.tsx`
- **导航与主操作规范映射**：

| 场景 | 含义 | Kubai Icons 组件 | 说明 |
| --- | --- | --- | --- |
| 侧栏主导航 | 态势 | `Radar` | 标签含 `sonar`、`scan`、`detect` |
| 侧栏主导航 | 项目 | `Folder` | 悬停开合动效 |
| 侧栏主导航 / 项目分区 / 任务工作台 | 流量审计 | `ActivitySearch` | 流量实时观测与检索 |
| 侧栏主导航 | Agent | `Bot` | 智能体角色与能力 |
| 侧栏主导航 | Agent 市场 | `Store` | 模板与模块市场 |
| 侧栏主导航 | 镜像 | `Layers` | 可信运行环境分层 |
| 侧栏主导航 | 设备 | `Smartphone` | 真实设备准入 |
| 项目分区 | 任务 | `Target` | 任务意图与目标 |
| 项目分区 | 账本 | `Receipt` | 用量账本 |
| 项目分区 / 任务工作台 | 风险报告 / 发现 | `ShieldAlert` | 安全风险发现 |
| 项目分区 / 平台治理 | 数据 / 配置中心 | `Database` | 数据与配置 |
| 项目分区 | 知识 | `BookOpen` | 项目知识库 |
| 项目分区 / 账号设置 | 设置 | `Settings` | 齿轮设置 |
| 平台治理 | 安全与访问 | `ShieldCheck` | 账号与访问控制 |
| 平台治理 | 凭据 | `Key` | Provider 密钥边界 |
| 任务工作台 | 总览 | `LayoutDashboard` | 任务总览 |
| 任务工作台 | 群聊 | `MessagesSquare` | 多 Agent 协作群聊与单聊切换 |
| 任务工作台 | 研究地图 | `Network` | 拓扑关系图 |
| 任务工作台 | 事实证据 | `Clipboard` | 独立证据记录 |
| 任务工作台 / 跨项目运行 | 任务运行 | `Activity` | 运行脉冲与状态 |
| 任务工作台 / 报告 | 报告 | `FileText` | 交付报告 |
| 主操作 | 搜索 / 外观 / 退出 / 折叠 | `Search`、`Monitor`、`Sun`、`Moon`、`User`、`LogOut`、`ChevronLeft`、`ChevronRight` | 保持原尺寸与颜色 |
| 主操作 | 更多操作 / 组合任务 / 下载 / 刷新 / 删除 / 吊销 | `MoreHorizontal`、`GitMerge`、`Download`、`FileDown`、`RotateCw`、`Trash`、`Ban` | 保持原尺寸与颜色 |
| 优先处理与市场 | 待办状态 / 可逆锁 / 官方目录 / 告警 | `UserAlert`、`ActivityAlert`、`TriangleAlert`、`Wrench`、`Lock`、`LockOpen`、`Library`、`CircleCheck` | 保持原尺寸与颜色 |
| 群聊与对话输入 | 发送 / 成员列表 / `@` 定向 / 广播 | `Send`、`Users`、`AtSign`、`Radio` | 遵循父级悬停与主题颜色令牌 |

- **无准确匹配、保留原图标的类别**：无边框关闭 `X`（Kubai 仅提供 `CircleX`）、旋转加载 `CircleNotch`、人工审批手势 `HandPalm`、上传图标 `UploadSimple`（Kubai 暂未提供通用 `Upload`）。

## 验证

每次图标替换或新增后必须运行：

```bash
pnpm --filter @deepsonar/web build
pnpm ci:unit:web-facts
pnpm ci:unit:docs-freshness
```

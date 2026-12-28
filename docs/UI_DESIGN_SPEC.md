# DeepSonar 界面设计规范

> 状态：Web 设计与评审规范。适用于新页面、既有页面改动和交互修复。核对基线：2026-12-28。规范不是全站验收记录。

修改 Web 界面前必须读本页与 [前端信息架构](../DESIGN.md#10-前端信息架构)。评审按 [注意力成本](architecture/11-engineering-specs.md#11-注意力成本评审830) 和本文末尾的检查项验收。

## 先让人知道下一步做什么

- 运行态势回答三个问题：哪些事要我处理，最近发生了什么，趋势如何。异常必须给出影响和可执行入口。队列截断时不把展示条数写成总数。
- 态势看板在 1440 × 900 首屏内同屏呈现核心指标、近期运行条与优先待处理队列；禁止顶栏与指标卡重复同一数字，禁止同一批记录同时画柱条与格点，多分类占比优先分段条或水平排行而非甜甜圈图。整数计数使用整数刻度，低基数（如 `< 5`）不渲染红绿百分比告警，指标卡拆分子项之和必须与主数字齐平；实时列表悬停单行时冻结顺序。
- 保留桌面侧栏、窄屏菜单、任务六视图和键盘操作。用现有路由表达位置，不把桌面工作台套进手机外框。后台刷新不抢焦点、不切换视图、不重播入场。
- 一组内容用一个表面。列表靠对齐和细分隔线分组，禁止卡片套卡片、每行彩色图标底板、英文装饰眉题、装饰仪表盘和无数据依据的状态。标题直接说内容，按钮说明动作；**禁止在页面标题或分区标题下方放整句功能导语、操作说明书或冗长空态解释**（控件、筛选器与按钮已自解释；仅不可见的系统边界或危险后果可保留一句极短提示）。
- **绝对禁止防御性免责长文**：不得把内部安全不变量翻译成面向用户的“免责墙”（如“存在尚未结清或结果未知的外部操作，必须保留原状态。责任方：平台管理员 · 缺失证据：……（待核实网关用量未计入此检查，不代表所有账目已结清）”“不构成自动重试授权”“非失败率 / 非未读 / 非未采用 / 非概率 / 非证据摘要”或 `root_status=`、`report_status=`、`started_at`）。这类约束由内核、鉴权与测试守卫；界面只给简短结论与可执行动作，统计口径一律折叠收纳。后端直接返回供前端渲染的 `data_notes` 适用同一规则并须收进折叠 `<details>`，由 `apps/web/src/ui-copy-guard.test.ts` 联合守卫。
- **默认仅展示中文能力名**：默认界面仅展示中文能力名，不得把内部英文蛇形操作名或冗长规则说明平铺占行（需要时放入悬停提示或点击展开）。
- **绝对禁止无异常噪音**：正常活跃任务（如 `pending` / `claimed` / `provisioning` / `running` 期间在途的 `effect_pending`）没有真实故障、阻塞或人工决策需求时，严禁展示“执行状态详情（维护者）”“需要维护者检查”或黄色警告框。没有异常，就不占据人类注意力。
- 表单文本输入样式必须排除 `:not([type="checkbox"]):not([type="radio"])`，字段角标 `label span` 不得覆盖复选框主文案；复选框选项使用独立语义类与主题令牌，禁止硬编码暗色 `text-zinc-*` 或 `bg-white/[...]`。主按钮在 `min-width` 或窄屏全宽下必须保持水平居中与对称内边距。
- 空数据、加载失败、无权限和计数为零必须分开。保留输入和上一份有效结果，标明刷新失败。危险操作写明对象和后果，不默认确认。
- 当前用户会话被服务端确认失效时，自动退出登录态、卸载受保护页面并停止轮询，复用现有登录页入口；重新登录后返回原站内路径（含查询参数与锚点），不自动重放此前失败的写请求。仅清理过期用户会话，不删除本机独立保存的 API Token，也不将其自动视为已登录用户；登录或改密输错密码、403 与网络/5xx 故障不触发全局退出。

## 外观与层级

以 Apple 原生应用的导航、分组列表和[流体交互](https://github.com/emilkowalski/skills/tree/main/skills/apple-design)为主。桌面参考 macOS 侧栏，窄屏参考 iOS 分段控件。冷雾色只用于辅助层级，不用暗色仪表盘或满屏毛玻璃代替信息结构。

- 品牌标志是无底板的渐变蓝鲸，保留圆润的双鳍、圆眼和微笑。头顶的水滴配两道向外扩散的探测波。脸颊和背部声波镂空，深色外观下眼睛高光用浅蓝色。浏览器标签页和站内 [DeepSonarMark](../apps/web/src/components/DeepSonarMark.tsx) 共用 [favicon.svg](../apps/web/public/favicon.svg)。在浅色和深色背景下以 16 px 检查鲸鱼轮廓和水波间距。未经明确要求不得更换品牌资产。
- 业务对象使用下文的统一图标，搜索、关闭、返回等通用操作复用已有图标库。关键操作保留可见的中文名称；收起侧栏时保留无障碍名称和悬停提示。浅色与深色都要检查未选中、选中及键盘焦点。画布图标旁用中文类型，不重复英文缩写。

- 外观为「跟随系统 / 浅色 / 深色」。默认跟随系统；切换只改变外观。启动与用户选择共用 [外观解析](../apps/web/src/accent-themes.ts)。
- 颜色只从 [全局样式](../apps/web/src/styles.css) 取值。底层 `--bg`，内容 `--panel`，抬升层 `--panel-raised`，文字 `--text` / `--muted`，操作 `--accent`，选中 `--surface-selected`。语义色独立于蓝色操作色。状态同时提供文字或形状。
- 全站统一冷色环境漫射底色与单表面磨砂玻璃，浅色外观禁止把纯白 `#ffffff` 实底卡铺在近白底上并嵌套双层边框。`--glow` 用于当前数据点或焦点链路。正文与辅助文字至少 4.5:1，大字和必要图形至少 3:1；测量叠色后的实际背景。高对比或减少透明度时改用实底与明确边界。
- 系统字体优先，中文保留苹方和项目字体。页面标题 26–34 px，分区标题 18 px，正文 14–16 px，辅助信息 12–13 px。使用相对字号，中文不拉开字距。动态数字等宽对齐，代码和标识符才使用等宽字体。
- 以 4 px 为间距基准。内容内边距 16–24 px，区块间距 24–32 px。容器圆角 18–22 px，胶囊形用于分段选择与状态。触屏主要操作热区至少 44 × 44 CSS px。共享规则见 [工作空间样式](../apps/web/src/workspace.css)。

## 业务图标：先认轮廓，再读状态

**设计记录 v1（2026-12-12）**。原版导航细线在小尺寸下难以分辨，项目曾同时用手画方框和文件夹，任务运行与任务目标都用靶心。改用统一轮廓，同一对象在侧栏、命令搜索、列表和画布复用同一个组件。图标说明“这是什么”，文字和状态点说明“现在怎样”。选中只改变前景和承托层，不换另一种轮廓。

![主导航与任务工作台的图标改版对照，含实际尺寸与放大细节](assets/business-icons-v1.png)

唯一实现入口：[BusinessIcons.tsx](../apps/web/src/components/BusinessIcons.tsx)。对照图是设计决策的历史快照，不是运行时资源。原图取自项目使用的 Phosphor 图标库，新图使用内联 SVG，使画布导出不依赖外部精灵文件。

| 对象 | 轮廓与识别点 | 取舍 |
| --- | --- | --- |
| 态势、项目 | 声呐双弧与扫描线；带折页和标签的文件夹 | 声呐指向全局观察，文件夹表达长期归属。数据导入导出不用文件夹。 |
| 审计 | 带脉冲波形的观察框 | 表达网络流量与审计证据流，替代通用地球仪图标。 |
| Agent、市场 | 单天线、双眼面罩；三段遮棚与门 | 保留机器人的对称结构，不画表情。市场用店面区分单个角色。 |
| 镜像、设备 | 三层叠片；带听筒与底栏的竖屏 | 区分可装载的软件和物理设备。 |
| 总览、研究地图 | 分栏窗格；一进两出的节点 | 区分信息摘要和拓扑关系。 |
| 事实证据、任务发现 | 夹板；带感叹号的放大镜 | 证据是记录，发现是待判断的线索，不用红色预判结论。 |
| 任务运行、报告 | 脉冲线；折角纸页与正文 | 运行图标本身不表示执行中；报告纸页不加对勾冒充交付成功。 |

**绘制与验收**：24 × 24 画板，主体距边约 2 格，主线宽 1.8 格，圆端点、圆转角。优先单色轮廓，必要的面罩或层片使用低透明同色填充。主导航 22 px，命令搜索 20 px，工作台 19 px。实际热区由按钮提供，图标不单独占焦点。新增对象先查现有语义；确需新增时，同步补充本表、渲染测试和明暗实尺寸对照。变更不得覆盖历史图版。

## 沉浸光感与 Liquid Glass

这是 Web 实现，不是 Apple 或鸿蒙的原生系统材质。工作区全局由 [工作空间样式](../apps/web/src/workspace.css) 提供统一冷色漫射环境光（禁止只在单页单独设底色导致切页跳色），各页主卡片、侧栏与工具浮层统一由 [共享材质样式](../apps/web/src/material.css) 的 `--glass-card-bg` / `--glass-card-bg-strong` 与 `data-glass` 控制单层磨砂深度、顶部镜面高光与柔和投影，不逐个组件硬编码 `#ffffff` 或嵌套双层外壳。高密度表格、长文本与抽屉采用高不透明度磨砂层（`--glass-card-bg-strong`）保障可读性，画布节点维持清晰稳底。原有字体与标志优先，不套用外部示例的品牌。

组件声明 `data-glass`，或在[共享材质样式](../apps/web/src/material.css)统一映射容器与第三方控件。模糊层、环境渐变层、反射高光层、细边与阴影层统一由这里控制，不逐个组件调色。五种浮层厚度分别用于：

| 厚度 | 场景 |
| --- | --- |
| `ultra-thin` 超薄 | 外观切换按钮、光感切换按钮 |
| `thin` 薄 | 搜索入口、画布筛选与缩放工具 |
| `regular` 常规 | 移动顶栏、工作台选项卡、广播面板 |
| `thick` 厚 | 命令菜单、搜索选择弹层 |
| `ultra-thick` 超厚 | 确认对话框 |

- 侧栏「光感」默认自适应。[效果选择](../apps/web/src/material.ts)只参考浏览器模糊支持与可见逻辑核心数，不把它当成 GPU 或帧率实测。弱档使用实底；均衡档缩小模糊半径；强档增加一次边缘流光。没有模糊能力时不能强开。
- 光照位置按控件坐标计算。按压缩放与光晕扩散不改变布局。键盘焦点不能依赖悬停光晕。减少动态优先于手动档位；高对比或减少透明度优先保证文字可读。
- 材质更新前，核对真实背景上的文字、图标、焦点和触控尺寸。菜单不能透出可辨认的底层文字。禁止用连续扫光、全屏渐变和粒子效果装饰工作区。

### 沉浸光感落地避坑清单

- **四区块同步登记**：新页面、新卡片或第三方组件壳（如 `.openui-report-*`、`.openui-human-*`、`.project-layout-header`、`.findings-risk-summary`）在 [共享材质样式](../apps/web/src/material.css) 必须成套接入四个区块：常规玻璃面（`--glass-card-bg`）、高密强玻璃面（`--glass-card-bg-strong`）、玻璃卡内嵌轻玻璃子块（`--glass-subcard-bg`，不叠二次模糊），以及 `html[data-effect="weak"]` 和 `prefers-reduced-transparency` / `prefers-contrast` / `forced-colors` 实底降级块；漏任一处都会造成局部失光或无障碍降级失效。
- **禁止双层 `backdrop-filter` 与透明壳残余模糊**：外层承托容器切换为透明壳时（例如非画布页的 `.task-workbench-content:has(> .theme-drawer)` 与 `> .theme-drawer`），除清空背景、边框与阴影外，必须显式设置 `backdrop-filter: none !important; -webkit-backdrop-filter: none !important;`，防止透明壳上的残余模糊在浅色或窄屏形成色带。底层常驻画布（`.task-workbench-content > .invisible` 内的 ReactFlow）须同步隐藏自身及后代（`opacity: 0 !important; visibility: hidden !important`），避免透过上层玻璃产生残影透底。
- **暗色回退特异性隔离与语义类名纳管**：局部样式表（如 [层级样式](../apps/web/src/ux-hierarchy.css)）中的暗色回退规则不得使用裸 `html:not([data-color-scheme="light"])`（其特异性高于 `material.css` 通用玻璃规则，会导致深色强/均衡档失光），必须收窄为 `html:not([data-color-scheme="light"]):is([data-effect="weak"], :not([data-effect]))`。禁止直接用裸 Tailwind 透明类（如 `bg-white/[.035]`）替代玻璃面，须挂语义类名交由 `material.css` 统一纳管。
- **动作卡网格等高与底栏单行对齐**：多列动作卡网格（如 `.ds-action-grid`）采用 `align-items: stretch`（禁止 `align-items: start`），卡片及外层链接铺满 `h-full` 纵向 flex，底栏用 `mt-auto` 贴底单行，操作按钮 `shrink-0`、元数据/引用 ID `min-w-0 truncate` 并保留 `title` 提示；同步清除防御性免责长文，避免单张卡被冗余说明撑高破坏网格对齐。
- **复用可搜索选择器**：筛选栏与表单禁止引入原生 `<select>`（会被 `pnpm ci:unit:searchable-selects` 拦截且脱离液态玻璃弹层材质），统一复用 `SearchableSelect` / `SearchableMultiSelect`。
- **计算样式探针矩阵验收**：材质变更不可只靠目测，须在隔离真实预览中通过脚本校验关键容器的计算样式（玻璃面含 `backdropFilter` 与 `backgroundImage`、透明承托壳 `backdropFilter === "none"`、内嵌子块无二次模糊），并覆盖 5 组实测矩阵：浅色强档、深色强档、弱档实底、375 px 窄屏与 `prefers-reduced-motion: reduce`。

## OpenUI 声明式界面与设计风格

OpenUI 用于把结构化结果（任务报告、证据链、简报）和受控人工决策表单以声明式组件树呈现，不替代高频列表、画布或高风险授权弹窗。本节沉淀 PR #1909（任务报告与人工介入表单）落地的统一视觉风格、契约边界与避坑规则。

### 视觉与设计风格

- **双层液态玻璃材质映射**：OpenUI 根级容器（如 `.openui-report-hero`、`.openui-report-toolbar`、`.openui-report-card`、`.openui-human-banner`、`.openui-human-card`）统一接入 [共享材质样式](../apps/web/src/material.css) 的常规玻璃面 `--glass-card-bg`；内部嵌套子块（如 `.openui-report-subcard`、`.openui-human-option`、`.openui-report-table-wrap`、`.openui-report-code`）统一使用轻玻璃内衬 `--glass-subcard-bg`，严禁叠加第二层 `backdrop-filter`。选中态使用 `--glass-input-focus-bg` 与 `--accent` 描边；警示态（`.is-attention`）仅在 `--glass-card-bg` 上低透明混色，不覆盖玻璃底色；同步维护 `html[data-effect="weak"]` 及 `prefers-reduced-transparency` / `prefers-contrast` / `forced-colors` 实底降级。
- **三段式信息节奏（先结论、后证据、再行动）**：
  - **展示型 OpenUI（报告 / 证据链 / 简报）**：Hero 结论与判定（Verdict）→ 关键指标网格（`MetricGrid`，等宽数字对齐）→ 结构化证据与路径（`FindingTable` / `AttackPath` / `EvidenceMatrix`）→ 优先级行动清单（`RemediationChecklist`）。
  - **交互型 OpenUI（人工介入 / 决策表单）**：风险横幅与只读上下文（`InterventionForm` / `ContextBrief`）→ 受控选择与确认控件（`DecisionChoice` 推荐项置顶、`ChecklistConfirm`、`TextInput`）→ 边界提示（`RiskNotice`）；默认提供「结构化表单 / 自由文本」胶囊双模式切换。
- **克制与零装饰**：沿用全站冷色漫射底色、系统字体与主题语义色令牌，禁止外库默认白底卡片、多彩主题色、无依据仪表盘与防御性免责长文。

### 共享协议与可信内核边界

- **单一白名单真相源**：使用 `@openuidev/lang-core` 与 `zod/v4` 在 [报告协议](../packages/shared-types/src/openui-report.ts) 和 [人工表单协议](../packages/shared-types/src/openui-human-form.ts) 定义唯一组件白名单、props 校验、载荷体积/节点/深度上限及受控动作枚举（如 `open_finding`、`open_fact`、`copy_text`，禁止任意外链跳转或脚本执行）。前后端校验、[报告渲染器](../apps/web/src/components/openui-report/OpenUIReportRenderer.tsx)、[表单渲染器](../apps/web/src/components/openui-human/OpenUIHumanFormRenderer.tsx) 与模型提示词共用同一契约。
- **安全硬拦截与只读隔离**：共享表单校验层硬拒绝收集明文密码、密钥、Token 或 Cookie 的字段，仅允许受管凭据引用（`*_ref` / `*_id` / `*_name`）；只读与终态上下文只渲染无按钮、无输入控件的预览态；表单提交仅生成受控文本草稿并经既有 `Idempotency-Key`、`expected_revision` 与渠道路由发送，不授予新权限，不将模型渲染按钮视作授权确认。
- **可修正拒绝与确定性回退**：Agent 提交非法 OpenUI 时通过 `RepairFeedback` 精确返回字段与规则错误，允许同会话修正且不中止 Job；渲染或落盘解析失败自动回退平台确定性模板；历史旧产物缺 OpenUI 时平稳降级 Markdown 视图。

### 接入实战避坑清单

- **表单草稿与自由文本状态隔离**：[HumanMessageComposer.tsx](../apps/web/src/HumanMessageComposer.tsx) 与 [HumanContinuationReply.tsx](../apps/web/src/HumanContinuationReply.tsx) 中，`onDraftChange` 严禁隐式把 `formattedBody` 写回自由文本 `body`；表单模式的提交按钮可用状态与提交正文必须统一读取当前 `formDraft.formattedBody`，避免全可选表单在「填写 → 逐字清空」后仍残留旧草稿并误提交；仅在用户主动切换到自由文本且自由文本为空时按需带入一次。DOM 回归测试必须覆盖「填写 → 清空 → 点击发送零调用 → 切自由文本校验空值」。
- **零外链离线 HTML 导出**：单文件离线 HTML 必须内联全部样式与极简交互脚本，响应头附严格 CSP 与 `X-Content-Type-Options: nosniff`，对嵌入脚本数据严格转义 `</script>` 边界；下载路由与原有导出共用权限、项目隔离与预热读白名单。
- **路由与表列四处联动**：新增只读导出路由须同步登记 [auth.ts](../apps/scheduler/src/auth.ts)（`ROUTE_SCOPES`）、[route-surface.manifest.ts](../apps/scheduler/src/route-surface.manifest.ts) 与 `openapi.ts`、[platform-maintenance.ts](../apps/scheduler/src/platform-maintenance.ts)（预热读白名单）以及 [管理 Skill API 参考](../skills/deepsonar-management/references/api.md)；数据库表新增可空列须同步全部 `to_jsonb(t)` 全行重建集成夹具，避免 `gate-db-core` / `gate-db-domain` 失败。

### 后续扩展准入边界

- **优先接入**：只读结构化证据与简报（Finding 证据链、项目交付简报、阶段收口摘要、目标驱动最近评估卡片与推进简报）和受控人工决策表单（项目目标驱动人工补充、场景化 `task_contract` 向导）。
- **明确禁止接入**：高风险授权与破坏性确认弹窗（删凭据、取消活跃 Job、结清 `unknown` 效果、清空重跑、目标写授权）、高频列表/大表格/画布（流量审计、任务运行列表、执行画布）以及安全与系统配置页（设置页、运行镜像管理）。

## 列表筛选栏

项目列表与任务工作台的事实证据、任务发现、任务运行共用 [FilterBar](../apps/web/src/components/FilterBar.tsx) 与[筛选样式](../apps/web/src/filter-bar.css)。新列表直接组合已有的 [SearchableMultiSelect](../apps/web/src/SearchableSelect.tsx)、单选或关键词框，不复制整条工具栏。

- 标签放在控件上方，保留可访问名称。同排输入、选择器与组合切换保持统一 44 px 高度与基线对齐；排序维度与升降序切换合并为单一组合控件，避免悬空独立按钮与双行副标题撑高。选中值、键盘焦点与展开状态可区分；非筛选默认项（如默认排序、每页条数）维持中性玻璃表面，仅活跃筛选项或非默认排序使用强调色。长值省略并保留完整提示。搜索框内置线性图标须在 44 px 输入框内显式垂直居中。根据容器宽度换列，不挤压表格。
- 单选和多选菜单与触发框同宽、同侧对齐。靠近窗口边缘时优先保证菜单在视口内。长选项换行，搜索行只显示一层焦点框。按压不能改变测量宽度，侧栏收放时重新定位。
- 页面负责查询、分页、计数口径与清空范围。组件只展示结果摘要并恢复焦点。区分「已加载」「当前页」和筛选后显示数，首屏加载或失败时不得显示假零。
- 有条件时才显示「清空筛选」。一次清空本组并重置相应分页，不删除其他视图条件、详情或项目范围。

项目任务、报告、风险使用[日期筛选](../apps/web/src/components/ProjectDateFilter.tsx)，标明时间含义和实际起止日。今天可单独查询，近 7 天含今天和前六天，近一个月从上月同日算到今天，缺少同日取上月末日。自定义允许同一天，日期倒序就地提示，取消时保留已应用范围。各列表在 URL 分别保存已选日期，选择「全部时间」只移除该列表日期限制。常用范围一次点击完成，无需逐条核对日期，只有自定义才展开日历输入框。

任务统计以当前日期范围内的列表为准。点击「实际运行中」等状态按钮只筛选卡片，保留统计基数。切换日期后立即隐藏旧结果，只有同一项目、列表和日期范围内的普通刷新失败才保留上次成功的数据。历史报告按生成时间从新到旧排列，「全部时间」沿用交付队列排序。

## 运行操作与画布账本

- 行内优先显示回复。重跑、忽略和强制退出收在同一个「更多运行操作」菜单。危险操作保留确认流程。
- CLI 使用图标与名称配对。Claude Code 用星形，Pi 用函数符号，DSH 用波纹，历史 Codex 用花括号，历史 OpenCode 用代码括号。复用 `CliBadge` 与 `CliIcon`。
- 人工消息与广播账本共用常规玻璃材质、字号和记录层级。只有存在对应画布节点的人工消息才提供可聚焦的详情入口。
- 参考 [liquid-glass](https://github.com/bilalgursen/liquid-glass) 的菜单锚点、折射边缘与分组方式。小控件统一使用 CSS 表面光和细边，背景模糊集中在浮层，避免列表逐行建立图形上下文。

## 交互与画布

- 按下立即反馈，松开才提交。按压缩放约 0.98，约 100 ms。选中背景从当前位置续接，使用 [应用入口](../apps/web/src/main.tsx) 的无回弹弹簧。不得用延时阻塞输入。拖动直接跟手，退出沿进入路径反向返回。
- 画布只读。活动信号沿实际连线移动，历史链路保持安静。悬停和键盘焦点都能辨别邻接关系。不得用动效暗示尚未发生的投递、读取或成功；广播注入不等于确认。
- 节点和连线必须始终对齐。不能同步插值时直接使用最终布局。后台增量不重置视口。大图减少持续运动，保留箭头、文字和状态。开启减少动态时取消非必要位移、脉冲和弹性，以静态选中或短淡变替代。

## 参考资料与采用边界

- 方向与设计描述：[Gemini 前端设计](https://github.com/google-gemini/demolab/tree/main/skills/gemini-frontend-design)、[DESIGN.md 格式](https://github.com/google-labs-code/design.md)、[样式提取](https://github.com/google-labs-code/stitch-skills/tree/main/plugins/stitch-design/skills/extract-design-md)、[提示词增强](https://github.com/google-labs-code/stitch-skills/tree/main/plugins/stitch-utilities/skills/enhance-prompt)。从真实任务与现有组件提取规则，不覆盖仓库根架构文件。
- 视觉与动效：[Atmospheric Glass](https://github.com/google-labs-code/design.md/blob/main/examples/atmospheric-glass/DESIGN.md)、[品牌演进](https://design.google/library/google-ai-era-visual-identity)、[现代 Web 动效](https://github.com/GoogleChrome/modern-web-guidance/blob/main/skills/modern-web-guidance/guides/ui-behaviors/motion.md)。取层级和反射，保留原品牌，不引入示例中的多彩背景。
- 体验验证：[无障碍排查](https://github.com/ChromeDevTools/chrome-devtools-mcp/tree/main/skills/a11y-debugging)、[响应式设计](https://web.dev/learn/design)。检查键盘、阅读顺序、触控热区与内容宽度。
- 仅在另有媒体需求时参考：[图片生成](https://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-nano-banana)、[视频生成](https://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-veo-3-1)。不作为产品界面依赖。

## 每次改动的检查项

1. 复用现有组件、搜索选择器和反馈机制。说明改动减少了哪一步人工判断，是否新增设置或维护成本。
2. 在隔离环境检查宽屏与窄屏（含 375 px）、明暗模式、键盘、减少动态、空态、失败恢复、取消及连续操作。切换外观或展开抽屉后必须等待过渡收敛再截屏；窄屏优先折叠次要角标最后截断名称；独立 SVG 不得引用藏在 `display:none` 容器内的 `<defs>`。画布还要检查缩放、切换视图、长图与后台刷新。
3. 记录实际数据规模、帧间隔、掉帧或布局偏移。提供可复现的本地预览或截图（无本地数据库时可以用模拟 API 配合 `DEEPSONAR_WEB_API_TARGET` 启动真实 Vite 预览，注意 [vite.config.ts](../apps/web/vite.config.ts) 会剥离 `/api` 前缀且启动先请求 `/auth/status`；模拟预览不替代后端集成验收）。开工前先核对分支是否对齐 `origin/main`，避免陈旧基线覆盖既有品牌资产或守卫测试。重大或跨页面改动必须独立复核，未测项目不得写成通过。
4. 运行 `pnpm ci:unit:web-facts`、`pnpm ci:unit:searchable-selects`、`pnpm ci:unit:dashboard-overview` 和适用的定向测试。规范或入口变化同时运行 `pnpm ci:unit:docs-freshness`。最终验收遵循[仓库门禁](../AGENTS.md)。

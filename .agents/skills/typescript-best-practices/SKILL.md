---
name: typescript-best-practices
description: DeepSonar 仓库 TypeScript 最佳实践。阅读或修改任意 .ts 或 .tsx 文件时使用。
paths: ["**/*.ts", "**/*.tsx"]
---

> 状态：**as-built（仓库开发 Skill）**。仅用于本仓库 `.ts` / `.tsx` 代码开发与评审，不得注入生产 Job。
> 同步日期：2026-12-29
> 上游来源：https://github.com/cursor/plugins/blob/main/pstack/skills/typescript-best-practices/SKILL.md

# TypeScript 最佳实践

优先用类型系统在编译期表达不变量，使非法状态无法构造；外部数据在入口边界完成一次解析与校验，内部代码直接信任类型。

| 规则 | 摘要 |
| --- | --- |
| 判别联合（Discriminated unions） | 用字面量判别字段（如 `kind`）建模变体，使不可能状态无法表示。禁止用布尔值加可选字段拼装状态包。 |
| 品牌类型（Branded types） | 用 `& { readonly __brand: "X" }` 标记原始类型防止混用。在边界校验一次。品牌值只能来自实际校验的类型守卫（`input is AgentId`），不得用 `as` 伪造。 |
| 构造式建模（Constructive modeling） | 直接构造只允许合法值的类型结构，如非空数组 `[T, ...T[]]`、偶数长度 `[T, T][]`、用 `start` + `duration` 表示时间区间。不依赖重复运行时守卫或假设存在精化类型。 |
| 最简全函数类型（Simplest total type） | 当所有操作对 `T[]` 都是全函数时保留 `T[]`。仅当宽松类型迫使调用处出现 `!`、类型断言或“理论上不会发生”的 `throw` 时，再收紧为 `NonEmpty<T>`。 |
| 用 `unknown` 代替 `any` | 所有外部数据一律标为 `unknown`，收窄后再使用。 |
| 优先 Schema 而非手写守卫（Schemas before guards） | 在逐字段手写类型守卫前，优先使用仓库已有的运行时 Schema 库（如 Zod）并从中推导类型（如 `z.infer`）。 |
| 禁止无校验 `as` 断言（No `as` casts） | 每个 `as` 都是潜在运行时崩溃点。仅在完成校验后才可转换。 |
| 类型收窄优先级（Narrowing hierarchy） | 判别字段 `switch` > `in` 运算符 > `typeof`/`instanceof` > 自定义类型守卫 > `as`。 |
| 类型守卫（Type guards） | 必须真实校验其断言。说谎的守卫比 `as` 更危险，因为它把缺陷藏在看似安全的函数名后。命名采用 `isX` 或 `hasX`。 |
| 穷尽性检查（Exhaustiveness） | 在 `default` 分支内联 `const _exhaustive: never = x;`（返回值分支返回它，void 分支用 `void _exhaustive;`），新增变体时由编译器直接报错。 |
| 用 `satisfies` 代替 `as` | 校验值符合目标类型，同时保留字面量类型，不拓宽类型。 |
| 边界校验（Boundary validation） | 在数据进入系统的边界解析为具名领域类型。`Record<string, unknown>`（无论如何命名）止步于边界解析。内部直接信任类型。 |
| 从 Schema 派生类型（Schema-derived types） | 新建接口前优先使用 `Pick`/`Omit`/`Parameters`/`ReturnType`/`Awaited`/`typeof` 从已有 Schema 或生成类型派生。 |
| 对象参数（Object args） | 优先传对象参数而非位置参数，使参数含义自解释且与顺序无关。每帧渲染、词法分析器、解析器等热点路径可豁免。 |
| 真实测试（Real tests） | 能真实运行的不要 mock。优先使用框架真实测试原语（含泄漏/资源释放检查），并在真实构建中验证 UI。仅 mock 本地无法运行的外部依赖。 |
| 结构化可观测日志（Structured telemetry） | 优先输出带足够定位上下文（如 ID）的结构化日志。交付代码中禁止使用 `console.log`。 |

代码示例见 [references/patterns.md](references/patterns.md)。

# TypeScript 模式示例

本文是 [SKILL.md](../SKILL.md) 中各条规则的代码示例。核心原则：用类型系统在编译期表达不变量，在数据入口边界完成一次校验并信任内部类型。

## 品牌类型（Branded types）

标记原始类型防止混用。在边界校验一次，下游代码直接信任该类型。

```ts
type AgentId = string & { readonly __brand: "AgentId" };

function isAgentId(input: string): input is AgentId {
  return isUUID(input);
}

function parseAgentId(input: string): AgentId {
  if (!isAgentId(input)) throw new Error(`Invalid agent id: ${input}`);
  return input;
}

function focusAgent(id: AgentId): void {
  /* input is trusted */
}
```

统一使用 `readonly __brand: "X"` 写法，不要另造约定。

## 判别联合（Discriminated unions）

用字面量判别字段建模变体。每个变体共享同一判别字段名且取值唯一，使矛盾状态无法表示。

```ts
// 避免：布尔值 + 可选字段允许矛盾状态并存。
type DiffState = { loading: boolean; diff?: GitDiff; error?: string };

// 推荐：只允许合法状态。
type DiffState =
  | { kind: "loading" }
  | { kind: "ready"; diff: GitDiff }
  | { kind: "error"; error: string };
```

选定一个判别字段名（`kind`、`type` 或 `tag`）并保持一致。

## 构造式建模（Constructive modeling）

直接由合法部分构造类型，而非用运行时检查反复约束宽松类型。

非空数组，使用可变元组：

```ts
type NonEmpty<T> = [T, ...T[]];

// 避免：T[] 迫使每个调用方重复检查长度
function pickWinner(entries: string[]): string {
  if (entries.length === 0) throw new Error("no entries");
  return entries[Math.floor(Math.random() * entries.length)];
}

// 推荐：类型上不可能存在空数组
function pickWinner(entries: NonEmpty<string>): string {
  return entries[Math.floor(Math.random() * entries.length)];
}
```

普通 `T[]` 进入时，用守卫收窄一次，事实随后沿类型传递：

```ts
const isNonEmpty = <T>(arr: T[]): arr is NonEmpty<T> => arr.length > 0;
```

偶数长度，使用二元组数组：

```ts
type Pairs<T> = [T, T][];
```

时间区间，使用起点加时长：

```ts
// 避免：靠注释维持不变量
type TimeRange = { start: Date; end: Date }; // start <= end

// 推荐：负数区间无法构造；需要终点时派生计算
type TimeRange = { start: Date; durationMs: number };
```

`durationMs` 保持普通 `number`。仅当原始数字可能被误传为时长时才加品牌标记，不要机械套用。选择使非法状态无法构造的表示法，再在之上提供读取辅助（如 `pairs.flat()`、`rangeEnd()`）。

## 最简全函数类型（Simplest total type）

不要过度收紧所有类型。当每个操作对 `T[]` 都是全函数时，保留 `T[]`：

```ts
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0); // [] 返回 0，完全安全
```

仅当宽松类型迫使使用处说谎时才收紧。典型信号是 `!`、`arr[0] as T` 与“理论上不会发生”的 `throw`：

```ts
// 避免：向编译器隐瞒部分函数风险
function newestSession(sessions: Session[]): Session {
  return sessions.at(0)!;
}

// 推荐：收紧输入类型，断言随之消失
function newestSession(sessions: NonEmpty<Session>): Session {
  return sessions[0];
}
```

将返回值放宽为 `Session | undefined` 是另一种全函数签名。

## 用 `unknown` 代替 `any`

外部数据一律标为 `unknown`，使用前先收窄。

```ts
// 避免
function handle(input: any) {
  return input.foo.bar;
}

// 推荐
function handle(input: unknown) {
  if (typeof input === "object" && input !== null && "foo" in input) {
    // 已收窄；编译器会校验属性访问
  }
}
```

外部来源包括 RPC 载荷、`JSON.parse`、`postMessage`、IPC、文件内容、环境变量与数据库查询结果。

## 优先 Schema 而非手写守卫（Schemas before hand-rolled guards）

为外部数据逐字段手写类型守卫前，先复用仓库现有的运行时 Schema 库与既有 Schema。让单一 Schema 负责校验并推导出 TypeScript 类型，避免 Schema、重复接口与手写守卫互相漂移。

```ts
import { z } from "zod";

const UserSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(["admin", "member"]),
});

type User = z.infer<typeof UserSchema>;

function parseUser(input: unknown): User {
  return UserSchema.parse(input);
}
```

失败属于预期分支时使用 `safeParse`。若仓库使用其他 Schema 库，采用其等价类型推导工具。不要为了单个守卫引入新的 Schema 依赖。

## 禁止无校验 `as` 断言（No `as` casts）

每个 `as` 都是潜在运行时崩溃点。仅在类型系统已验证断言后才可转换。

```ts
import { z } from "zod";

// 避免
const user = data as User;

// 避免
function isUser(data: unknown): data is User {
  return typeof data === "object" && data !== null && "id" in data;
}

// 推荐
const userSchema = z.object({ id: z.string(), name: z.string() });
type User = z.infer<typeof userSchema>;

function parseUser(data: unknown): User {
  return userSchema.parse(data);
}
```

当类型先于 Schema 定义时，用目标类型标注校验器；若校验器证明的属性少于目标类型，编译器会直接报错（例如从下列对象删掉 `name` 将无法编译）：

```ts
type User = { id: string; name: string };

const userSchema: z.ZodType<User> = z.object({ id: z.string(), name: z.string() });
```

从现有代码重构掉 `as` 时，先定位 TypeScript 无法推导的原因：

- 缺少判别字段：补充判别字段，改为判别联合。
- 源类型过宽（如 `Record<string, unknown>`）：先收窄。
- 边界无类型：用负责该形状的 Schema 解析；仅在尚无 Schema 时新增。
- 确实无法直接表达：改用品牌类型或 `satisfies`。

## 类型收窄优先级（Narrowing hierarchy）

从首选到兜底：

1. **判别联合 `switch` / `if`。** 编译器自动收窄。
2. **`in` 运算符。** `"key" in obj` 收窄到包含该键的变体。
3. **`typeof` / `instanceof`。** 用于原始值与类实例。
4. **自定义类型守卫。** 以上手段不足时使用。
5. **`as` 断言。** 仅在校验完成后使用。

```ts
function area(s: Shape): number {
  if ("radius" in s) return Math.PI * s.radius ** 2; // 收窄为圆
  return s.width * s.height; // 收窄为矩形
}
```

## 类型守卫（Type guards）

守卫必须真实校验其断言。说谎的守卫比 `as` 更危险。

```ts
function isCircle(s: Shape): s is Shape & { kind: "circle" } {
  return s.kind === "circle";
}
```

能用判别字段直接收窄时优先用判别字段。

## 穷尽性检查（Exhaustiveness）

在 `default` 分支中把判别值赋给 `never` 类型的局部变量。

```ts
// 返回值的 switch
function area(s: Shape): number {
  switch (s.kind) {
    case "circle":
      return Math.PI * s.radius ** 2;
    case "rect":
      return s.width * s.height;
    default: {
      const _exhaustive: never = s;
      return _exhaustive;
    }
  }
}

// void 语句 switch
function handle(s: Shape): void {
  switch (s.kind) {
    case "circle":
      drawCircle(s);
      break;
    case "rect":
      drawRect(s);
      break;
    default: {
      const _exhaustive: never = s;
      void _exhaustive;
    }
  }
}
```

返回值 `switch` 返回 `_exhaustive`，语句 `switch` 使用 `void _exhaustive;`。

## 用 `satisfies` 代替 `as`

`satisfies` 校验类型而不拓宽字面量类型。

```ts
// 避免：会拓宽类型，丢失字面量类型。
const config = { theme: "dark", cols: 3 } as Config;

// 推荐：完成校验并保留字面量类型。
const config = { theme: "dark", cols: 3 } satisfies Config;
// config.theme 类型为字面量 "dark"，而非 string
```

## 边界校验（Boundary validation）

在数据进入系统的边界校验一次，内部代码直接信任类型。

- **协议线格式**（proto、JSON-RPC）：解析时使用 `ignoreUnknownFields`，避免前向兼容新增字段破坏旧客户端。
- **持久化 JSON**：使用带版本号的 blob，并在解析外层加 `try/catch`。
- **禁止在深层调用链重复校验。**

## 从 Schema 派生类型（Schema-derived types）

当 `.proto`、OpenAPI 规范、GraphQL Schema 或数据库迁移已定义形状时，从生成类型派生，避免重复声明。

```ts
// 避免：重复定义形状，Schema 变更时会漂移。
type CheckSummary = {
  totalCount: number;
  checks: { name: string; status: string }[];
};
function renderChecks(s: CheckSummary) {
  /* ... */
}

// 推荐：从已有 Schema 生成类型派生。
import type { ChecksMessage } from "<generated module>";
function renderChecks(s: Pick<ChecksMessage, "totalCount" | "checks">) {
  /* ... */
}
```

编写新接口前，优先考虑 `Pick`、`Omit`、`Parameters`、`ReturnType`、`Awaited` 与 `typeof`。

## 对象参数（Object args）

```ts
// 避免：两个参数对调后仍可通过编译。
openFile(uri, {
  startLineNumber: 10,
  startColumn: 1,
  endLineNumber: 10,
  endColumn: 1,
});

// 推荐：与参数顺序无关，含义自解释。
openFile({
  uri,
  selection: {
    startLineNumber: 10,
    startColumn: 1,
    endLineNumber: 10,
    endColumn: 1,
  },
});
```

每帧渲染、词法分析器、解析器等分配成本敏感的紧凑循环热点路径可豁免。

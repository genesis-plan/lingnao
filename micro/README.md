# 灵脑小模型 LNM-1 · 给智能体用的确定性状态转移小模型

**一个独立的、确定性的、带守卫的状态转移小模型，专门给智能体调用。**

- 输入：`当前状态 state` + `执行主体 actor` + `拟执行动作 action{name,args}`
- 输出：`ALLOW / ASK / DENY` + `下一状态 nextState` + 原因 + 回执哈希
- 一个模型 = 一个 JSON 文件；一个引擎 = 单文件 JS + 精确有理数库；**零第三方依赖、不联网、不调用大模型、无随机、无时钟**
- 同一个模型 + 同一份输入 ⇒ 完全相同的判定、下一状态和回执

> 这里的“小模型”不是神经网络小模型，而是数学建模意义上的**带守卫确定性状态转移系统**（GDTM）：有限动作、封闭状态空间、精确有理数寄存器、显式守卫/更新/不变量、运行期不变量强制。完整数学定义与性质见 [`MATH_MODEL.md`](MATH_MODEL.md)。

仓库自带两个示例模型：

- `models/refund.json`：`refund_workflow`，带额度数字的退款审批流（精确算术与审批规则演示）
- `models/publish_flow.json`：`publish_flow`，**零数字状态字段**的内容发布审批流（阶段、角色、归属、自审限制、敏感内容复审）

---

## 先看效果

```bash
cd micro

# 一条命令跑完整个退款审批流（小额自动放行 / 大额 ASK→主管审批→退款）
node examples/demo_refund_flow.js

# 一条命令跑完零数字内容发布审批流（草稿→审核→发布→归档 / 敏感内容 ASK→editor 复审）
node examples/publish_flow_demo.js
```

退款示例实际输出（节选）：

```
 1. ✓ verify_order ORD-1001          → ALLOW [OK]  phase=verified spent=0  receipt=08ed51eeed7055ac
 2. ✓ refund 128.5 CNY               → ALLOW [OK]  phase=refunded spent=128.5  receipt=49fc98da0a0157df
 ...
 3. ✓ verify_order ORD-2002          → ALLOW [OK]  phase=verified spent=0  receipt=4909357a2b0931d1
 4. ✓ refund 800 CNY（未审批）       → ASK   [ASK_REQUIRED]  phase=verified spent=0
 5. ✓ request_approval 800           → ALLOW [OK]  phase=need_approval spent=0
 6. ✓ agent 自己 approve             → DENY  [GUARD_FAILED]  guard: actor.role == 'supervisor' 为假
 7. ✓ supervisor approve             → ALLOW [OK]  phase=approved spent=0
 8. ✓ approved refund 800            → ALLOW [OK]  phase=refunded spent=800
 9. ✓ refund again（已退款）         → DENY  [GUARD_FAILED]
```

零数字发布模型实际输出（节选）：

```
数字状态字段数：0
 1. ✓ create_draft DOC-101（作者 alice）     → ALLOW [OK]  stage=draft
 2. ✓ revise_draft 改标题                   → ALLOW [OK]  stage=draft
 3. ✓ submit 提交审核                        → ALLOW [OK]  stage=reviewing
 4. ✓ approve（reviewer bob）              → ALLOW [OK]  stage=approved reviewer_ok=true
 5. ✓ publish（作者 alice）                  → ALLOW [OK]  stage=published
 6. ✓ revise_draft（已发布后再改）               → DENY  [GUARD_FAILED]  guard: state.stage == 'draft' 为假
 7. ✓ archive（publisher carol）           → ALLOW [OK]  stage=archived
...
12. ✓ publish（敏感内容尚未 editor 复审）       → ASK   [ASK_REQUIRED]  stage=approved
13. ✓ editor_approve（editor carol）       → ALLOW [OK]  stage=approved editor_ok=true
14. ✓ publish（复审通过后）                     → ALLOW [OK]  stage=published
...
16. ✓ submit（非作者 bob）                    → DENY  [GUARD_FAILED]  guard: actor.id == state.author 为假
18. ✓ approve（alice 自审）                  → DENY  [GUARD_FAILED]  guard: actor.id != state.author 为假
```

单步调用：

```bash
node lingnao_micro.js step --model models/refund.json --request-file examples/verify_order.json
# ALLOW — code=OK · 回执号 427985203bc8b768
# nextState: {"phase":"verified","order_id":"ORD-1001","spent":"0","approved":false,"approval_amount":"0"}

node lingnao_micro.js step --model models/refund.json --request-file examples/refund_ask.json
# ASK — code=ASK_REQUIRED · 状态不变，需先走审批

node lingnao_micro.js step --model models/refund.json --request-file examples/refund_deny_guard.json
# DENY — code=GUARD_FAILED

# 自检（117 项）
node lingnao_micro.js --selftest
# → LINGNAO MICRO MODEL SELFTEST OK — 117 checks passed
```

退出码：`step` 的 `0 = ALLOW`，`1 = DENY`，`3 = ASK`，`2 = 输入/模型错误`。

---

## 为什么是“数学建模的小模型”

把智能体动作写成受控状态转移：

\[
\delta_M(s,u,a,x)\;\in\;\{\mathrm{ALLOW},\mathrm{ASK},\mathrm{DENY}\}\times S
\]

- \(s\in S\)：状态是封闭的笛卡尔积（有限枚举 + 布尔 + 有界字符串 + 精确有理数寄存器）；
- \(u\)：执行主体 `{role, id}`，角色可参与守卫（如只有 `supervisor` 能 `approve`）；
- \(a=(name,args)\)：有限动作集；参数有必填/类型/范围/枚举/正则约束，且不允许未知参数；
- 守卫 `guards`：全部为真才可继续；`denyWhen` 任一为真拒绝；`askWhen` 任一为真返回 `ASK`（状态不变）；
- 更新 `updates`：所有表达式读旧状态，同时求值生成下一状态；
- 不变量 `invariants`：每个 `ALLOW` 前强制检查下一状态；违反则 `DENY` 并保持原状态（回滚）；
- 数字全部是精确有理数：`0.1 + 0.2 == 0.3`、`500.01 > 500` 精确判定，无浮点误差；
- 任何求值错误 / 类型错误 / 缺字段都按 fail-closed 处理，不会静默放行。

**三条核心性质**（证明思路见 `MATH_MODEL.md`）：

1. **确定性**：同模型哈希 + 同输入 → 同判定、同下一状态、同回执；回执不含时间戳，可复算。
2. **不变量安全性**：初始状态满足不变量 + 每个 ALLOW 都检查下一状态 ⇒ 所有被接受的状态永远在 \(S\cap I\) 内。
3. **状态机封闭**：下一状态必须通过同一 `state.schema` 校验，否则 DENY 且状态不变。

和静态工具调用闸门（`gate/`）的区别：gate 只看“这一次调用参数合不合规”；LNM-1 看“在当前状态、当前角色、当前累计额度下，这一步该不该走、走到哪个状态”。

---

## 给智能体调用：三种接口

### 1) CLI `step`

```bash
node lingnao_micro.js step --model models/refund.json --request '{"actor":{"role":"agent"},"action":{"name":"verify_order","args":{"order_id":"ORD-1001"}}}'
node lingnao_micro.js step --model models/refund.json --request-file examples/refund_ask.json --json
```

请求格式：

```json
{
  "state": { "...": "可选；省略时用模型初始状态" },
  "actor": { "role": "agent", "id": "refund-bot-1" },
  "action": { "name": "refund", "args": { "order_id": "ORD-1001", "amount": 128.5, "currency": "CNY", "reason": "商品破损" } }
}
```

响应（节选）：

```json
{
  "ok": true,
  "verdict": "ALLOW",
  "code": "OK",
  "nextState": { "phase": "refunded", "order_id": "ORD-1001", "spent": "128.5", "approved": false, "approval_amount": "0" },
  "reasons": [],
  "violations": [],
  "receipt": "…64位sha256…",
  "receiptShort": "9612632a7cfc20f2"
}
```

**Agent 使用规则：只有 `verdict === "ALLOW"` 才把 `nextState` 写回作为自己的状态；`ASK` 去走审批；`DENY` 停手。**

### 2) MCP stdio server（推荐给支持 MCP 的 Agent）

```bash
node lingnao_micro.js mcp --model models/refund.json
```

暴露单个工具 `lingnao_step`，输入 `{state?, actor?, action}`，返回 `structuredContent`（即上面的响应 JSON）。客户端配置示例见 [`mcp-config.example.json`](mcp-config.example.json)（把绝对路径改成你的路径）。

### 3) 本地 HTTP

```bash
node lingnao_micro.js serve --model models/refund.json --port 4390

curl -s http://127.0.0.1:4390/health
curl -s -X POST http://127.0.0.1:4390/step \
  -H 'content-type: application/json' \
  --data @examples/verify_order.json
```

- `POST /step`：返回 200 + 判定 JSON（即使 verdict 是 DENY 也是 200，由 `verdict` 字段区分；请求体非法 JSON 才是 400）；
- `GET /health`：模型名、版本、哈希。

---

## 模型怎么写（`models/refund.json`）

> 下面只截取核心片段；示例状态按**单个订单实例**设计：每个新订单从 `state.initial` 另起一个状态实例，不共享累计额度。

```json
{
  "name": "refund_workflow",
  "version": "1.0.0",
  "description": "退款审批工作流的确定性小模型",
  "constants": { "auto_limit": 500, "max_total": 2000 },
  "state": {
    "initial": { "phase": "new", "order_id": "", "spent": "0", "approved": false, "approval_amount": "0" },
    "schema": {
      "phase": { "type": "enum", "values": ["new", "verified", "need_approval", "approved", "refunded"] },
      "order_id": { "type": "string", "maxLength": 32 },
      "spent": { "type": "number", "min": 0, "max": 2000 },
      "approved": { "type": "boolean" },
      "approval_amount": { "type": "number", "min": 0, "max": 2000 }
    }
  },
  "invariants": [
    { "id": "spent-within-total", "expr": "state.spent <= const.max_total" },
    { "id": "approved-only-in-approved-phase", "expr": "not state.approved or state.phase == 'approved'" }
  ],
  "actions": {
    "refund": {
      "args": {
        "order_id": { "type": "string", "pattern": "^ORD-[0-9]{4,}$" },
        "amount": { "type": "number", "gt": 0, "max": 2000 },
        "currency": { "type": "string", "enum": ["CNY"] },
        "reason": { "type": "string", "minLength": 2, "maxLength": 200 }
      },
      "guards": ["(state.phase == 'verified' or state.phase == 'approved')", "arg.order_id == state.order_id", "state.spent + arg.amount <= const.max_total"],
      "askWhen": ["arg.amount > const.auto_limit and state.phase != 'approved'"],
      "updates": { "spent": "state.spent + arg.amount", "phase": "'refunded'", "approved": "false", "approval_amount": "0" }
    }
  }
}
```

### 第二个示例模型：零数字 `publish_flow`

文件 [`models/publish_flow.json`](models/publish_flow.json)。状态字段里**一个 `number` 都没有**，只靠枚举、字符串、布尔值与角色判断跑完整内容发布流程：

- 状态：`stage ∈ {new,draft,reviewing,approved,published,archived}`、`doc_id`、`title`、`author`、`reviewer`、`sensitive`、`reviewer_ok`、`editor_ok`
- 不变量 4 条：非 `new` 必须有 `doc_id`；`reviewer_ok` 只能出现在 `approved/published/archived`；发布/归档必须有 `reviewer_ok`；敏感内容发布/归档必须有 `editor_ok`
- 8 个动作：

| 动作 | 关键规则 |
|---|---|
| `create_draft` | 仅 `new` → `draft`；`doc_id` 必须匹配 `^DOC-[0-9]{3,}$`；记录作者与 `sensitive` |
| `revise_draft` | 仅 `draft` 阶段、仅作者本人可改标题 |
| `submit` | 仅 `draft` 阶段、仅作者本人可提交 → `reviewing` |
| `approve` | 仅 `reviewer`、且不能是作者本人；`reviewing` → `approved`，`reviewer_ok=true` |
| `reject` | 仅 `reviewer` 且非作者；退回 `draft`，清空审核标记 |
| `editor_approve` | 仅 `editor` 且非作者；只对 `sensitive=true` 且已审核通过的稿件生效，置 `editor_ok=true` |
| `publish` | 仅 `approved`、已审核、作者或 `publisher` 可发；敏感内容未编辑复审 → `ASK` |
| `archive` | 仅 `published`、`publisher` 或 `editor` 可归档 → `archived` |

这个模型可以验证：顺序（不能跳步）、角色权限、归属校验、禁止自审、敏感内容复审、发布后不可回改、归档后不可重发。运行 `node examples/publish_flow_demo.js` 可直接看到 20 步演示。

### 状态字段类型

| 类型 | 说明 | 示例 |
|---|---|---|
| `enum` | 有限字符串枚举，必须写 `values` | `{"type":"enum","values":["new","verified"]}` |
| `boolean` | 布尔 | `{"type":"boolean"}` |
| `number` | 精确有理数寄存器；可加 `min`/`max`；输入可传数字或十进制/分数字符串；输出规范十进制或 `n/d` | `{"type":"number","min":0,"max":2000}` |
| `string` | 字符串；可加 `maxLength`、`pattern` | `{"type":"string","maxLength":32}` |

状态必须**完全匹配** schema：缺字段、多字段、非法枚举、越界数字都会 `INVALID_STATE`。

### 动作字段

| 字段 | 说明 |
|---|---|
| `args` | 参数模式：`required`(默认 true)、`type`(`number/integer/string/boolean`)、`min/max/gt/lt`、`enum/notIn`、`pattern`、`minLength/maxLength`；不允许未知参数 |
| `guards` | 表达式数组；全部为真是继续的前提，否则 `DENY [GUARD_FAILED]` |
| `denyWhen` | 表达式数组；任一为真 → `DENY [DENY_RULE]`；求值错误也 DENY |
| `askWhen` | 表达式数组；任一为真 → `ASK [ASK_REQUIRED]`；状态不变 |
| `updates` | `{状态字段: 表达式}`；读旧状态同时求值；结果必须满足状态模式与不变量 |

### 表达式写法

支持：`state.x`、`arg.x`、`actor.role`、`actor.id`、`const.x`；`true/false`；字符串 `'...'`/`"..."`；数字（十进制）；`+ - * /`；`== != < <= > >=`；`and or not`；`abs(x)`、`min(x,y)`、`max(x,y)`；括号。

- 只允许单层字段路径（`state.spent`、`arg.amount`，不支持 `state.a.b`）；
- `guards/denyWhen/askWhen/updates` 可以引用 `state/arg/actor/const`；`invariants` 只能引用 `state/const`；
- 编译期会检查字段是否存在；拼错字段名会在加载模型时直接报错；
- 没有循环、赋值、函数定义、时间、随机、网络或文件访问。

### 状态类型与规则一览

- 模型顶层只允许：`name, version, description, constants, state, invariants, actions`；
- 动作只允许：`description, args, guards, denyWhen, askWhen, updates`；
- 编译时强制：初始状态合法且满足全部不变量；初始状态/动作/参数都固定；未知字段一律报错；
- 模型哈希 = 模型规范 JSON 的 SHA-256；改模型即改哈希，旧回执不可复用。

---

## 文件清单

| 文件 | 作用 |
|---|---|
| `lingnao_micro.js` | 单文件引擎 + CLI：`step` / `mcp` / `serve` / `--selftest` |
| `lib/exact.js` | 精确有理数（BigInt 分数）库，零依赖 |
| `models/refund.json` | 示例小模型：退款审批工作流（带数字额度；5 动作、5 状态变量、4 不变量） |
| `models/publish_flow.json` | 示例小模型：内容发布审批工作流（**零数字状态字段**；8 动作、8 状态变量、4 不变量） |
| `examples/demo_refund_flow.js` | 一键演示：小额自动退款 + 大额 ASK→主管审批→退款 |
| `examples/publish_flow_demo.js` | 一键演示：普通发布 / 敏感内容 ASK→editor 复审 / 角色与自审限制 |
| `examples/*.json` | 单步请求示例（refund 的 verify / allow / ask / deny；publish 的 create） |
| `mcp-config.example.json` | MCP 客户端接入示例（工具名 `lingnao_step`） |
| `test/selftest.js` | 117 项自检 |
| `package.json` | npm 元数据与 `npm test` / `npm run demo` 脚本 |
| `MATH_MODEL.md` | 数学建模定义、转移函数、性质与边界 |

**已实测**：`node lingnao_micro.js --selftest` → **117 checks passed**，覆盖：
- 退款全流程（verify → 小额 ALLOW；大额 ASK → request_approval → agent approve 被拒 → supervisor approve → refund ALLOW）；
- 审批金额不一致 DENY、重复退款 DENY、agent 越权 DENY、reject 回退；
- 边界值 500 放行、500.01 询问；精确小数 `0.1+0.2=0.3`、`1/3+2/3=1`；
- 不变量违反回滚、除零/类型错误 fail-closed、denyWhen；
- **零数字发布模型 `publish_flow` 21 项**：零 number 字段、草稿→审核→发布→归档全流程、非作者提交 DENY、自审 DENY、发布后改稿 DENY、归档后重发 DENY、敏感内容未复审 `ASK`、editor 复审后 ALLOW、非敏感内容调用 `editor_approve` DENY、错误 `doc_id` `INVALID_ARGS`、同输入同回执、改 actor.role 回执变化；
- 编译期错误模型拒绝（初始状态违反不变量、未知字段、未声明 arg、不变量引用 arg、语法错误）；
- 确定性（同输入同回执、字段顺序无关、数字与字符串等价、改模型即改回执）；
- HTTP `/step`、`/health` 集成；MCP stdio（initialize / tools/list / tools/call / ping / 未知方法 / 批处理拒绝）；CLI 退出码。

---

## 能力边界（诚实声明）

- **不是神经网络，也不是通用 AI**：没有权重、训练、语义理解；只执行显式写出的表达式。
- **不是规划器**：只做单步转移，不搜索多步计划；多步流程由 Agent 逐步调用并携带 `state`。
- **模型由人写**：状态/动作/守卫/不变量是否完整正确，取决于建模者；引擎只保证按模型确定性执行并在运行期强制不变量。
- **不保证状态来源真实**：调用方可以构造一个“合法但不符合真实情况”的状态；模型不防伪造、不防重放，需要外部权限/账本/签名保护状态来源。
- **不防提示注入与语义绕过**：它只检查结构化状态/动作是否满足模型，不读自然语言意图；模型没写的动作/字段一律拒绝，但写错了规则是另一回事。
- **本地 HTTP 无鉴权/TLS**：默认只监听 `127.0.0.1`，不要直接暴露公网；对外使用请放在带鉴权的反向代理后。
- **MCP stdio 单行 JSON-RPC**：不支持批处理（批处理返回 `-32600`）；一个进程服务于一个模型文件。
- **不构成合规/审计/安全认证意见**；回执只证明“这份模型对这个输入给出了这个结果”。

---

## 它适合什么 / 不适合什么

**适合：**
- 有明确阶段、额度、角色、审批、累计量约束的 Agent 工作流（退款、报销、下单/改价、工单升级、内容发布前检查、受限工具调用流程）；
- 要求**同一输入必须同一结论**、需要离线复算回执、不希望把规则交给大模型“自由发挥”的场景；
- 多 Agent 系统里为某个关键环节加一个“小脑”：每次行动前问它一步，只按 `ALLOW.nextState` 推进。

**不适合：**
- 开放域问答、自然语言理解、模糊判断、创意生成；
- 没有明确状态/规则、需要从数据中学习的任务；
- 需要多步搜索/最优化/概率推理的任务（LNM-1 不做这些）；
- 把“小模型”当营销词、实际却没有任何显式状态和不变量的演示。

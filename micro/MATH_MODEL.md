# 灵脑小模型 LNM-1 · 数学建模说明

> 这里的“小模型”不是神经网络小模型，也不是大模型蒸馏版；它是一个**带守卫的确定性状态转移模型**（Guarded Deterministic Transition System with Registers，简称 GDTM）：
>
> 给定「当前状态 \(s\)、执行主体 \(u\)、拟执行动作 \(a=(name,args)\)」，唯一确定地输出：
> **判定 \(v\in\{\mathrm{ALLOW},\mathrm{ASK},\mathrm{DENY}\}\)、下一状态 \(s'\)、原因码、回执哈希**。
>
> 一个模型 = 一个 JSON 文件；一个引擎 = 单文件 JS + 精确有理数库；不联网、不调大模型、零第三方依赖。

---

## 1. 形式化定义

模型六元组（把常量、状态、动作、守卫、不变量、哈希都算进去）：

\[
M = \bigl(C,\; S,\; U,\; A,\; \{\mathrm{Args}_a\}_{a\in A},\; \{P_a,D_a,Q_a,f_a\}_{a\in A},\; I,\; h(M)\bigr)
\]

| 符号 | 含义 | 对应模型 JSON |
|---|---|---|
| \(C\) | 常量集合（数字/字符串/布尔） | `constants` |
| \(S\) | 状态空间（封闭的笛卡尔积） | `state.schema` |
| \(s_0\in S\) | 初始状态 | `state.initial` |
| \(U\) | 执行主体空间：\(u=(role,id)\) | 请求里的 `actor` |
| \(A\) | 有限动作名集合 | `actions` 的键 |
| \(\mathrm{Args}_a\) | 动作 \(a\) 的带类型参数空间 | `actions[a].args` |
| \(P_a\) | 前置守卫（全部为真才可继续） | `actions[a].guards` |
| \(D_a\) | 硬拒绝条件（任一为真就拒绝） | `actions[a].denyWhen` |
| \(Q_a\) | 询问/审批条件（任一为真返回 ASK） | `actions[a].askWhen` |
| \(f_a:S\times U\times \mathrm{Args}_a\to S\) | 下一状态更新函数 | `actions[a].updates` |
| \(I\subseteq S\) | 安全不变量 | `invariants` |
| \(h(M)\) | 模型规范 JSON 的 SHA-256 | 自动计算 |

### 1.1 状态空间 \(S\)

状态是一个**封闭**的笛卡尔积：

\[
S=\prod_{i=1}^{n} D_i,\qquad D_i\in\{\text{有限枚举},\;\mathbb{B},\;\mathbb{Q}\cap[min,max],\;\Sigma^{\le L}\cap R\}
\]

- **enum**：有限字符串集合，例如 `phase ∈ {new, verified, need_approval, approved, refunded}`；
- **boolean**：\(\{true,false\}\)；
- **number**：精确有理数 \(q\in\mathbb{Q}\)，来自十进制字符串/数字/分数串，带可选上下界；内部用 BigInt 分数 \(n/d\) 存储，输出为规范十进制（能有限小数）或 `n/d`；
- **string**：有界字符串，可选 `maxLength` 与正则 `pattern`。

状态元组不允许缺字段、也不允许多字段：缺字段、未知字段、越界值、非法枚举都会在进入判定前被拒绝（`INVALID_STATE`），保证 \(s\in S\) 才继续。

### 1.2 表达式语言

守卫、拒绝/询问条件、更新表达式都由下面这个**纯函数小语言**构成（无循环、无赋值、无函数定义、无时间/随机/IO）：

```
e ::= true | false | number | string
    | ('state' | 'arg' | 'actor' | 'const') '.' ident
    | 'not' e | e 'and' e | e 'or' e
    | e ('==' | '!=' | '<' | '<=' | '>' | '>=') e
    | e ('+' | '-' | '*' | '/') e
    | '-' e
    | 'abs' '(' e ')' | 'min' '(' e ',' e ')' | 'max' '(' e ',' e ')'
    | '(' e ')'
```

语义要点：

- 数字一律为精确有理数 \(\mathbb{Q}\)：`0.1 + 0.2 == 0.3` 精确成立，`500.00 == 500` 成立，`500.01 > 500` 精确；
- `and` / `or` 只接受布尔值并短路；比较运算只接受数字（`==/!=` 也支持字符串、布尔）；
- 除零、类型不匹配、缺字段等求值错误**不会放行**：在守卫中视为假，在 `denyWhen`/`askWhen` 中直接判 DENY（fail-closed）；
- 编译期做静态字段检查：`state.x` 必须是已声明状态字段、`arg.x` 必须是该动作参数、`const.x` 必须是已声明常量、不变量只能引用 `state` 与 `const`；未知字段/拼写错误在加载模型时直接报错。

### 1.3 参数与状态校验

- 动作参数必须符合 `args` 模式（`required/type/min/max/gt/lt/enum/notIn/pattern/minLength/maxLength`），且**不允许未知参数**；
- 数值参数允许 JSON number 或十进制/分数字符串（如 `128.5` 或 `"257/2"`），归一化为有理数后进入表达式；
- `actor` 必须含非空 `role`，可含 `id`；缺省为 `{role:"agent", id:""}`；未知字段拒绝。

---

## 2. 单步转移函数 \(\delta_M\)

定义动作在给定输入下**可受理**（eligible）：

\[
E(s,u,a,x)\iff s\in S\;\land\;u\in U\;\land\;a\in A\;\land\;x\in \mathrm{Args}_a\;\land\;\bigwedge P_a(s,u,x)=\top\;\land\;\bigwedge D_a(s,u,x)=\bot
\]

转移函数：

\[
\delta_M(s,u,a,x)=
\begin{cases}
(\mathrm{DENY},\; s,\; \text{INVALID\_* / UNKNOWN\_ACTION / GUARD\_FAILED / DENY\_RULE}) & \neg E(s,u,a,x)\\[2mm]
(\mathrm{DENY},\; s,\; \text{EVAL\_ERROR}) & E\land \text{某个条件求值错误}\\[2mm]
(\mathrm{ASK},\; s,\; \text{ASK\_REQUIRED}) & E\land \bigvee Q_a(s,u,x)=\top\\[2mm]
(\mathrm{DENY},\; s,\; \text{UPDATE\_ERROR / INVALID\_NEXT\_STATE}) & E\land \neg Q_a\land f_a(s,u,x)\notin S\\[2mm]
(\mathrm{DENY},\; s,\; \text{INVARIANT\_VIOLATION}) & E\land \neg Q_a\land f_a(s,u,x)\in S\land f_a(s,u,x)\notin I\\[2mm]
(\mathrm{ALLOW},\; f_a(s,u,x),\; \text{OK}) & E\land \neg Q_a\land f_a(s,u,x)\in S\cap I
\end{cases}
\]

**执行顺序是固定且显式的：**

1. 请求形状与 `state` 校验（不合法 → `INVALID_STATE`）；
2. `actor` 校验（不合法 → `INVALID_ACTOR`）；
3. 动作存在性与 `args` 校验（→ `UNKNOWN_ACTION` / `INVALID_ARGS`）；
4. `guards` 全部为真，否则 `GUARD_FAILED`；
5. `denyWhen` 任一为真则 `DENY_RULE`；
6. `askWhen` 任一为真则 `ASK_REQUIRED`（状态不变）；
7. 计算 `updates`（所有更新表达式读**旧状态**，同时求值）；
8. 校验下一状态模式（→ `INVALID_NEXT_STATE`）；
9. 校验全部不变量（→ `INVARIANT_VIOLATION`）；
10. 通过才返回 `ALLOW` 与 `nextState`。

> 关键设计：**只有 ALLOW 会改变状态**。ASK 和 DENY 的 `nextState` 恒等于输入状态，因此“被拦/被问”不需要回滚，天然无副作用。

---

## 3. 可证明的性质

### 定理 1（确定性）

对同一个模型哈希 \(h(M)\) 与同一组规范输入 \((s,u,a,x)\)，\(\delta_M\) 的输出（判定、原因码、下一状态、原因列表、回执哈希）唯一且恒定。

**证明思路：** 所有表达式节点是 \(\mathbb{Q}\cup\Sigma^*\cup\mathbb{B}\) 上的纯函数；没有时间、随机、网络、全局可变状态；更新先读旧状态、按固定字段顺序生成新状态；状态/参数/actor 都有唯一规范化序列化；回执为规范 JSON 的 SHA-256。对 AST 结构归纳即可得唯一求值结果，固定步骤顺序给出唯一分支。∎

### 定理 2（不变量安全性 / 归纳不变式）

若初始状态 \(s_0\in S\cap I\)，且调用方每次都把上一步返回的 `nextState` 作为下一步 `state`（或使用模型初始状态），则任何被 `ALLOW` 接受并返回给调用方的状态 \(s'\) 都满足 \(s'\in S\cap I\)。

**证明思路：** 基础情形：模型编译时强制检查 \(s_0\in S\cap I\)，否则拒绝加载。归纳步：假设当前 \(s\in S\cap I\)，每个 ALLOW 分支在返回前都执行步骤 8 与 9：若 \(f_a(s,u,a,x)\notin S\) 或 \(\notin I\) 就改为 DENY 并返回原状态 \(s\)；只有 \(s'=f_a(s,u,a,x)\in S\cap I\) 才 ALLOW。∎

说明：这是**运行期强制不变量**（runtime enforcement），不是用 Coq/Lean 证明“不变量写对了”。不变量是否完整表达业务安全要求，取决于建模者。

### 定理 3（状态机封闭 / 类型安全）

任何 ALLOW 返回的 `nextState` 都能通过同一 `state.schema` 的校验；任何 `INVALID_STATE` 的输入都不会被执行动作或更新状态。证明由步骤 1、8 的检查与 `validateNormalizedState` 的类型约束直接得到。∎

### 定理 4（精确算术）

所有数值寄存器和数值参数在引擎内都是精确有理数；`+ - * / abs min max` 的误差为零；边界判断（如 `amount <= 500`、`spent + amount <= 2000`）无二进制浮点误差。输出十进制仅在分母只含因子 2、5 时生成有限小数，否则输出精确分数 `n/d`，下一步仍可无损读回。∎

### 定理 5（回执绑定）

\[
r = \mathrm{SHA256}\bigl(\mathrm{canon}(h(M),s,u,a,x,v,\text{code},s',\text{reasons},\text{violations})\bigr)
\]

对模型、输入、判定、下一状态、原因列表任一改动，回执哈希改变（在 SHA-256 碰撞抗性假设下）。回执不含时间戳，所以可离线重算、逐字节复现。∎

### 复杂度

- 单步判定时间：\(O(|s|+|x|+|E|)\)，其中 \(|E|\) 是涉及表达式 AST 的总节点数；无搜索、无迭代；
- 空间：状态与参数大小线性；有理数位宽随运算增长，但模型边界（预算、范围、动作数）给出实际有限界；
- 编译期：线性扫描模型 JSON，并对初始状态与不变量做一次求值。

---

## 4. 示例模型 `refund_workflow`

实际文件见 [`models/refund.json`](models/refund.json)。

### 4.1 常量与状态

常量：`auto_limit = 500`，`max_total = 2000`。

状态空间：

\[
\begin{aligned}
phase &\in \{new, verified, need\_approval, approved, refunded\}\\
order\_id &\in \Sigma^{\le 32}\\
spent &\in \mathbb{Q}\cap[0,2000]\\
approved &\in \mathbb{B}\\
approval\_amount &\in \mathbb{Q}\cap[0,2000]
\end{aligned}
\]

初始状态：

\[
s_0=(phase=new,\; order\_id="",\; spent=0,\; approved=false,\; approval\_amount=0)
\]

### 4.2 不变量 \(I\)

1. `spent >= 0`
2. `spent <= const.max_total`
3. `not state.approved or state.phase == 'approved'`
4. `not (state.phase == 'refunded') or state.spent > 0`

模型编译时检查 \(s_0\) 满足全部不变量；每次 ALLOW 前检查下一状态满足全部不变量。

### 4.3 动作转移表

| 动作 | 主体/参数约束 | 前置 `guards` | `askWhen` | 更新 `updates` |
|---|---|---|---|---|
| `verify_order` | `order_id` 匹配 `^ORD-[0-9]{4,}$` | `phase == new` | — | `phase=verified`, `order_id=arg.order_id`, 其余清零 |
| `request_approval` | `amount > 500` 且 `≤ 2000`，订单号匹配 | `phase==verified`, 订单号一致, `amount>auto_limit`, `spent+amount≤max_total` | — | `phase=need_approval`, `approved=false`, `approval_amount=amount` |
| `approve` | `actor.role == supervisor`，订单号匹配 | `phase==need_approval`, 订单号一致 | — | `phase=approved`, `approved=true` |
| `reject` | `actor.role == supervisor`，订单号匹配 | `phase==need_approval`, 订单号一致 | — | `phase=verified`, `approved=false`, `approval_amount=0` |
| `refund` | `amount>0`, `≤2000`; `currency=CNY`; `reason` 2–200 字; 订单号匹配 | `phase∈{verified,approved}`, 订单号一致, `spent+amount≤max_total`, 若 `phase==approved` 则 `amount==approval_amount` 且 `approved==true` | `amount > auto_limit and phase != approved` | `spent += amount`, `phase=refunded`, `approved=false`, `approval_amount=0` |

### 4.4 可达控制流

```
                 verify_order
   new ─────────────────────────────► verified ◄──────── reject ────────┐
                                         │  │                            │
                      refund ≤ 500       │  │ refund > 500 → ASK         │
                      (ALLOW)            │  └──────── request_approval ──► need_approval
                                         ▼                               │
                                     refunded                     approve(supervisor)
                                                                         ▼
                                                                      approved
                                                                         │
                                                       refund=approval_amount (ALLOW)
                                                                         ▼
                                                                      refunded
```

`ASK` 不改变状态：`refund 800` 从 `verified` 返回 ASK 后，状态仍是 `verified`；必须先 `request_approval`，再由 `supervisor` 执行 `approve`，之后 `refund 800` 才 ALLOW。若主管 `reject`，回到 `verified`。

### 4.5 一个小验证

若当前 `spent=800`, `phase=verified`，提出 `refund 1500`：
- 参数合法；`guards` 中 `spent + amount = 2300 > 2000` 为假 → `DENY [GUARD_FAILED]`，状态不变。

若把模型改成 `guards` 不写额度检查，仅依赖状态上界与不变量：
- 更新后 `spent=2300` 先被状态模式拒绝（`INVALID_NEXT_STATE`）或先通过模式但被不变量 `spent <= max_total` 拒绝（`INVARIANT_VIOLATION`），仍不会 ALLOW。这就是运行期不变量兜底。

---

### 4.6 第二个示例模型：零数字 `publish_flow`

实际文件见 [`models/publish_flow.json`](models/publish_flow.json)。它证明 LNM-1 不依赖数字也能完成完整判定：状态空间中没有任何 `number` 类型，只有枚举、字符串、布尔：

\[
\begin{aligned}
stage &\in \{new, draft, reviewing, approved, published, archived\}\\
doc\_id, title, author, reviewer &\in \Sigma^{\le n}\\
sensitive, reviewer\_ok, editor\_ok &\in \mathbb{B}
\end{aligned}
\]

不变量 \(I\)：

1. `state.stage == 'new' or state.doc_id != ''`
2. `not state.reviewer_ok or state.stage in {approved, published, archived}`（实际写成等价的 `or` 表达式）
3. `not (state.stage == 'published' or state.stage == 'archived') or state.reviewer_ok`
4. `not ((state.stage == 'published' or state.stage == 'archived') and state.sensitive) or state.editor_ok`

有限动作集包含 8 个动作：`create_draft`、`revise_draft`、`submit`、`approve`、`reject`、`editor_approve`、`publish`、`archive`。它们用 `guards` 约束阶段、角色（`author/reviewer/editor/publisher`）、归属（`actor.id == state.author`）与禁止自审（`actor.id != state.author`），用 `askWhen` 在“敏感内容尚未编辑复审”时返回 `ASK`，不变量在每次 `ALLOW` 前兜底。全部 20 步演示与 21 项自检通过，说明确定性、不变量安全性与回执性质对非数值状态同样成立。

---

## 5. 与静态工具调用闸门的区别

| | 静态工具闸门（`gate/`） | 灵脑小模型 LNM-1（`micro/`） |
|---|---|---|
| 输入 | `{tool, arguments}` | `{state, actor, action}` |
| 是否有状态 | 无，单次独立 | 有，状态显式传递、逐步演化 |
| 规则表达能力 | 字段约束 | 字段约束 + 前置守卫 + 拒绝/询问条件 + 更新 + 不变量 |
| 典型行为 | 参数合规就放行 | 同样参数可能因阶段/角色/累计额度/批准金额而 ASK 或 DENY |
| 回执 | 单次调用哈希 | 绑定模型哈希 + 输入状态 + 下一状态 + 判定 |
| 数学对象 | 单个谓词 \(P(x)\) | 状态转移系统 \(F_M(s,u,a,x)\) |

一句话：**gate 是“这一下能不能调”；LNM-1 是“这个动作在当前状态下一步会走到哪、该不该走”。**

---

## 6. 边界（不声称什么）

- **不是神经网络**：没有权重、没有训练、没有概率输出；也不会“理解自然语言”，只执行显式建模的表达式；
- **不是通用规划器**：只做单步转移 \(F_M\)，不做多步搜索/最优策略/强化学习；多步流程由 Agent 逐次调用并携带 `state`；
- **不是通用世界模型**：状态变量与动作必须由建模者按业务显式列出，是“小模型”也是其局限；没建模的变量/动作一律拒绝（封闭世界）；
- **不证明业务规则正确**：不变量安全性定理保证“运行期不越出 \(I\)”，但 \(I\) 写得对不对由建模者负责；
- **调用方必须保护状态**：模型拒绝非法状态，但不防重放、不防调用方伪造一个合法但不符合真实业务的状态；需要外部账本/权限/签名来保证状态来源；
- **不构成合规、审计或安全认证意见**。

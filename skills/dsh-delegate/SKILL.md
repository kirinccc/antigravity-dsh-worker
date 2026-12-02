---
name: dsh-delegate
description: >-
  把重活委派给本地 DeepSeek Harness（dsh）并依据确定性回执验收的完整 SOP。
  当任务涉及 2 个以上文件改动、超过 30 行代码、重构、补齐单测，或需要多轮
  “编译报错 → 修改 → 重跑测试”时使用。Use this skill when a coding task should be
  delegated to the local DSH Worker plugin instead of being done by the main model.
---

# DSH 委派与验收 SOP

目标：**高智力模型只做架构师与终审官**，读写代码、反复编译调试交给本地 `dsh`；
验收由 MCP 服务端的确定性门禁负责，主模型只看几百字结构化回执，绝不为了"确认"再通读一遍全量代码。

## 第 1 步：摸底（只读，不烧额度）

- 需要了解目录结构、核心接口签名或调用链时，调用 `dsh_explore`：
  - `workspace_dir`：目标 Git 仓库绝对路径
  - `question`：要回答的具体问题（越具体越好）
  - `scope_paths`：可选，聚焦的目录/文件（如 `["src/auth/"]`）
- 若 `dsh_explore` 返回结果以 `[WARNING: READ-ONLY VIOLATION]` 开头，说明探路改动了文件，
  必须用 `dsh_read_diff` 检查并告知用户。
- 主模型**不要**为了摸底自己 Read/Grep 大量文件。

## 第 2 步：写单（任务单质量决定成败）

`task_spec` 必须写清四件事，缺一项就容易被判 failed 或越界：

1. **目标**：要达成什么行为，验收标准是什么。
2. **接口契约**：函数/类/接口的签名、返回结构、错误语义。
3. **约束条件**：不能改的模块、不能跑的迁移、保持兼容、不新增依赖等。
4. **边界说明**：明确允许改哪些文件、哪些情况应回 `BLOCKED:`。

同时给出：

- `allowed_paths`：**精确**的相对路径/glob 白名单（如 `["src/auth/**", "tests/auth/**"]`）；
  留空表示只记录改动、不做越界告警。
- `protect_existing_tests`：默认 `true`，禁止改已有测试文件；新建测试文件不受保护。
- `verify_cmds`：服务端会独立执行的验收命令（如 `["npm run typecheck", "npm test -- src/auth"]`）。
  必须能在非交互环境跑完；**不要在命令里写 watch 模式**。
- `timeout_sec`：默认 420s（30–900 可调），长测试/大重构再上调。
- **派单粒度**：单次控制在 1–3 个文件 / 预计 ≤ 400 行新增代码；大阶段拆成多单串行，
  避免 dsh 长时间推理触发超时。

## 第 3 步：派发（必须视觉提醒）

1. 在回复开头输出：`⚡ [DSH 委派] <一句话概括>`。
2. 调用 `dsh_execute`，参数按上面写单结果填写。
3. 等待回执；期间服务端每 15s 发一次 MCP 进度心跳，卡片显示运行态。

## 第 4 步：闭环（按状态决策，不重读全量代码）

| `status` | 处置 |
| :--- | :--- |
| `running` | 任务仍在后台执行（软等待到期先行返回，避免 MCP 3 分钟硬超时）。调用 `dsh_wait({ task_id })` 继续等待并拿最终回执，切勿视为失败或重复派单。 |
| `done` | 直接依据回执总结交付。**禁止**把所有改动文件重读一遍。 |
| `warn` | 先看 `out_of_scope_files` / `head_changed`；只对异常文件调用 `dsh_read_diff`（单文件、带截断）抽检，然后决定接受、人工修改或返工。 |
| `failed` | 看 `gate_results[].error_tail`（已去 ANSI、≤15 行）定位问题；必要时 `dsh_read_diff` 抽检 1 个关键文件，再返工。 |
| `timeout` | 说明超时与 `deviations_or_assumptions`；上一轮已有 `touched_files` 时，返工只要求补齐剩余文件或修报错，不要重头重做已完成文件；必要时缩小任务范围后再派。 |
| `blocked` | 把 DSH 的疑问原样转达用户确认，不要自行猜测推进。 |
| `busy` | 同仓互斥（同一仓库已有任务在跑）或已达 `DSH_MAX_CONCURRENT` 并发上限；不同仓库可直接并发，同仓请稍后重试。 |

返工：重新调用 `dsh_execute` 并带 `retry_from_task_id: <上一轮 task_id>`，
服务端会自动把上一轮失败门禁、越界文件、**已改动的 `touched_files`（含 `[NEW]` 标记）** 与修正要求拼进新的 `task_spec.md`；
上一轮新建的测试文件在本轮不会被误判为"受保护的既有测试"。返工时只补剩余缺口，不要重头重做。

## 硬性禁忌

- 禁止让 dsh 执行 `git commit`（回执会标记 `head_changed: true` 并降级为 warn）。
- 禁止在 `verify_cmds` 里使用交互式/watch 命令。
- 禁止把全量日志塞进对话：用户要看日志时，让他点任务卡片/看板里的"查看完整日志"
  （App 隐藏工具按需拉取，0 额外 token）。

# DSH Worker (`antigravity-dsh-worker`)

> Google Antigravity plugin that delegates heavy coding, refactoring, and testing to local DeepSeek Harness (`dsh`) with deterministic Git verification gates and zero-token-overhead MCP App cards.

把**重活外包给本地 DeepSeek Harness（`dsh`）**、由**确定性代码门禁**验收的 Google Antigravity 插件。

- 高智力 Gemini 只做架构师与终审官：拆任务单、审精简回执。
- 本地 `dsh --profile headless` 负责读代码、写代码、反复编译跑测试。
- MCP 服务端在代码层独立做 Git 基线、`git diff`、白名单越界、测试保护与验收命令，
  **不盲信 dsh 的口头汇报**，只把 250–500 token 的结构化回执喂回主模型。
- 聊天流内联任务卡片 + 侧边栏/全局状态看板；完整日志由 App 专属隐藏工具按需拉取，
  **人眼看全量、模型看不到，0 额外 token**。

---

## 1. 前置条件

| 依赖 | 要求 |
| :--- | :--- |
| Node.js | `^22.19.0` 或 `>=24.0.0`（MCP Server 与 dsh 共用） |
| DeepSeek Harness | 本机可运行的 `dsh`（`dsh --version` 有输出），至少支持 `--profile headless` |
| 凭据 | `DEEPSEEK_API_KEY` 环境变量；若未设置，插件会尝试读取 `$DSH_HOME/.credentials.yaml` 的 `refs.DEEPSEEK_API_KEY`（`DSH_HOME` 默认 `~/.dsh`） |
| Git | 目标工作区必须是 Git 仓库（可无 commit），门禁依赖 Git 基线 |

> headless profile 默认禁用 DSH 的凭据服务，因此**必须**通过环境变量或上面的凭据文件提供 Key。
> 插件只会把 Key 注入 dsh 子进程环境，绝不写入日志、绝不返回给模型。

## 2. 工作原理

```text
Antigravity (Gemini) ── dsh_execute(task_spec, allowed_paths, verify_cmds) ──► MCP Server
                                                                              │
   1. 互斥锁（僵尸锁自愈） ──────────────────────────────────────────────────┤
   2. Git SHA-256 基线快照（含执行前脏文件） ────────────────────────────────┤
   3. 落盘 task_spec.md，极简短提示词拉起 dsh --profile headless ────────────┤
   4. 总超时 / 静默超时 / 进程树强杀 / 15s 进度心跳 / full.log 流式落盘 ─────┤
   5. 独立门禁：HEAD 篡改、真实改动集、白名单、既有测试保护、verify_cmds ────┤
   6. 状态判定 + receipt.json + history.jsonl ───────────────────────────────┘
                                                                              │
Antigravity (Gemini) ◄── 精简结构化回执（status/touched_files/gate_results/…）┘
```

状态优先级：`timeout` > `blocked` > `failed` > `warn`（越界或 HEAD 变更）> `done`。

## 3. 安装

### 方式 A：直接部署目录（本机无 `agy` CLI 时唯一可用方式）

插件是按目录自动发现的，只要把整个 `dsh-worker/` 放进 Antigravity 的全局插件目录即可：

```text
~/.gemini/config/plugins/dsh-worker/
├── plugin.json
├── mcp_config.json
├── assets/  agents/  rules/  skills/
└── mcp-server/
    ├── dist/          # 必须包含编译产物 dist/index.js 与 dist/ui/*.html
    └── node_modules/  # 必须包含运行依赖（@modelcontextprotocol/sdk、zod、picomatch）
```

步骤：

1. 克隆仓库并构建：
   ```bash
   git clone https://github.com/kirinccc/antigravity-dsh-worker.git dsh-worker
   cd dsh-worker/mcp-server
   npm install && npm run build && npm test && npm run smoke
   ```
2. 复制整个 `dsh-worker/` 到 `~/.gemini/config/plugins/dsh-worker/`（含 `mcp-server/dist`、`mcp-server/node_modules`，可先执行 `npm prune --omit=dev` 精简依赖体积）。
3. 如果本机 `dsh` **不在 PATH**：编辑目标副本的 `mcp_config.json`，把
   `"DSH_BIN": "dsh"` 改成绝对路径；Windows 桌面版通常类似
   `"<DeepSeek_Harness_Install_Dir>\\resources\\runtime\\cli\\bin\\dsh.cmd"`，macOS/Linux 用 `which dsh` 的结果。
   （插件会解析 `.cmd` shim 到真实的执行入口，不会把任务正文交给 shell。）
4. 在 Antigravity 中打开 **Customizations** 页面，确认 `dsh-worker` 已出现并启用（默认启用）。
5. 新开一个对话，输入**“检查 DSH Worker 环境状态”** 完成首轮自检：看板应显示
   `dsh` 路径与版本、Node 版本、`api_key: set`、锁空闲。

### 方式 B：`agy` CLI

```bash
agy plugin validate --strict ./dsh-worker
agy plugin install ./dsh-worker
agy plugin list
```

## 4. 配置（`mcp_config.json` 的 `env`）

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PLUGIN_DATA` | Antigravity 注入 | 持久化数据目录（锁、历史、运行日志），不要手改 |
| `DSH_BIN` | `dsh` | dsh 可执行文件；可写绝对路径（推荐 Windows 指向 `dsh.cmd`） |
| `DSH_PROFILE` | `headless` | 使用的 dsh profile |
| `DSH_DEFAULT_TIMEOUT_SEC` | `420` | `dsh_execute` 的默认总超时（省略 `timeout_sec` 时动态读取，钳制在 30–900） |
| `DSH_DEFAULT_WAIT_SEC` | `140` | `dsh_execute` / `dsh_wait` 的默认软等待上限（0–165），到点先返回 `running` 避免宿主 3 分钟硬超时 |
| `DSH_IDLE_TIMEOUT_SEC` | `360` | 静默超时：stdout/stderr 无输出**且**工作区无新改动超过该值（并确认子树 CPU 无推进）才强杀；`0` 关闭 |
| `DSH_PERMISSION_MODE` | 代码默认 `workspace-write` / `mcp_config.json` 预设 `danger-full-access` | `dsh_execute` 的 dsh 沙箱预设：`workspace-write` / `danger-full-access` / `read-only`。Windows `workspace-write` ACL 会阻塞 `pytest` / `gradlew` 等子进程自检，故随插件的 `mcp_config.json` 预设 `danger-full-access`；该模式下改动范围、测试保护与越界审计仍由 MCP 服务端独立门禁保障，`dsh_explore` 恒为 `read-only` |
| `DSH_VERIFY_TIMEOUT_SEC` | `120` | 每条 `verify_cmds` 的超时（最小 `10`） |
| `DSH_MAX_CONCURRENT` | `0` | 最大并发仓库数（`0` 表示不限制；设为正整数时超限返回 `busy`） |
| `DSH_MAX_RETAINED_RUNS` | `200` | `${PLUGIN_DATA}/runs` 最多保留的历史任务目录数（`0` 关闭清理；活跃锁对应目录永不删除） |

## 5. 工具

| 工具 | 可见性 | 作用 |
| :--- | :--- | :--- |
| `dsh_status` | 模型 + App | 环境体检（dsh/Node/Key/锁/统计/最近 10 次） |
| `dsh_explore` | 模型 + App | **只读**探路，返回压缩摘要；服务端校验无文件改动 |
| `dsh_execute` | 模型 + App | 落盘任务单 → 拉起 dsh → 独立门禁 → 精简回执 |
| `dsh_wait` | 模型 + App | 软等待到期后接续等待并取回最终回执（避免宿主 3 分钟硬超时） |
| `dsh_read_diff` | 模型 + App | 按需抽检单个文件的 `git diff`（带行数截断） |
| `dsh_get_run_log` | 仅 App | 按 `task_id` 读 `full.log`（尾部/全文）与 `receipt.json` |
| `dsh_get_dashboard_data` | 仅 App | 看板刷新（环境 + 统计 + 历史） |

MCP Server 在插件内名为 `dsh`，宿主会命名空间化为 `dsh-worker_dsh`。

## 6. 数据目录（`${PLUGIN_DATA}`）

```text
${PLUGIN_DATA}/
├── locks/
│   └── <16位sha256>.lock.json   # 按仓库根目录分锁（含 PID 存活检测与僵尸锁自愈）
├── history.jsonl                # 每次派单一行索引（看板与统计用）
└── runs/<task_id>/
    ├── task_spec.md             # 交给 dsh 的任务单（返工时自动并入上一轮失败信息）
    ├── full.log                 # dsh 的 stdout/stderr 原始日志（分节标记）
    └── receipt.json             # 完整结构化回执（含错误尾部与越界原因）
```

`task_id` 形如 `20261202-203000-a4f21c`。

## 7. 开发与自检

```bash
cd mcp-server
npm install
npm run typecheck     # tsc 主工程 + src/ui/**/*.ts（tsconfig.ui.json）静态校验
npm run build          # tsc -> dist/index.js + esbuild 单文件 HTML -> dist/ui/*.html
npm test               # vitest：门禁、适配器、状态存储、并发锁与 v1.4 回归用例
npm run smoke          # 真实 stdio JSON-RPC 冒烟（45 项工具/资源/元数据校验）
```

> 部署到 `~/.gemini/config/plugins/dsh-worker` 后，可在该目录再跑一次
> `node mcp-server/scripts/smoke-test.mjs` 验证安装副本可正常启动。

## 8. 设计边界（V1.4）

- 同仓互斥、多仓并发：按 Git 仓库根目录（`git rev-parse --show-toplevel`）分锁，不同仓库可同时运行 `dsh_execute`；同一仓库（含不同子目录与 Windows 大小写差异路径）依然严格串行互斥；可通过 `DSH_MAX_CONCURRENT` 可选限制最大并发仓库数；僵尸锁自动恢复。
- Monorepo 子目录门禁与安全边界：`snapshotBaseline` / `computeChangeSet` 统一以 Git 仓库根目录为基准并映射到 `workspace_dir` 坐标系，子目录派单修改兄弟包（`../...`）即使白名单为空也会被拦截为 `outside_allowed_paths`；`dsh_read_diff` 校验 `realpathSync` 阻止符号链接逃逸，并拒绝读取 `.gitignore` 忽略的敏感文件。
- 不做 `git worktree` 同仓并行、不做远程分布式执行、不做模型代理劫持。
- `dsh_explore` 使用只读权限预设；`dsh_execute` 的权限预设由 `DSH_PERMISSION_MODE` 决定（代码默认 `workspace-write`，`mcp_config.json` 部署预设 `danger-full-access` 以便运行 `pytest` / `gradlew` 自检），自动批准；无论哪种预设，改动集、白名单、既有测试保护与 `verify_cmds` 都由服务端门禁独立审计。
- 超时标黄降级：若 `dsh` 触发超时，但 `!blocked`、配置了 `verify_cmds` 且全部通过、`touched_files > 0`、无越界且未改 HEAD，则返回 `status: 'warn'` 并写入 `timed_out: true` 标记，提示人工抽检完整性。

## 9. 故障排查

| 现象 | 处理 |
| :--- | :--- |
| 看板 `dsh: NOT FOUND` | `DSH_BIN` 未命中：改成 dsh 绝对路径（见 3.3），然后重启该 MCP Server |
| `api_key: missing` / `MISSING_CREDENTIAL` | 设置 `DEEPSEEK_API_KEY`，或确认 `$DSH_HOME/.credentials.yaml` 有 `refs.DEEPSEEK_API_KEY` |
| `status: busy` 长时间不恢复 | 锁记录的进程已死会自动清理；若为误判可删除 `${PLUGIN_DATA}/locks/*.lock.json` |
| `status: timeout` | 任务太大或测试太久：缩小范围 / 加大 `timeout_sec`；静默超时阈值见第 4 节 |
| `status: warn` + `head_changed` | dsh 擅自 `git commit`：用 `git reset --soft HEAD~1` 撤回后返工，或人工确认提交 |
| 卡片/看板空白 | 确认 `dist/ui/task-card.html`、`dashboard.html` 已随插件复制；资源 MIME 必须是 `text/html;profile=mcp-app` |
| 改了插件代码不生效 | MCP Server 是常驻进程：在 **MCP Servers** 设置里重启 `dsh-worker_dsh`，或新开对话 |

## 10. 安全说明

- 凭据仅从 `DEEPSEEK_API_KEY` 或 `$DSH_HOME/.credentials.yaml` 读取，只注入 dsh 子进程环境；
  `dsh_status` 只返回 `set` / `missing` 与来源，不返回明文。
- 门禁用**执行前 SHA-256 基线**判定真实改动，因此 dsh 即使 `git add` / `git commit` 也无所遁形。
- 越界与既有测试改动只做告警并降级为 `warn`，不会静默通过。

## 11. 更新记录

### v1.4.0（2026-12-03）稳定性治理与全链路加固

针对 89 次真实派单数据审计与源码级潜伏缺陷完成系统性治理：

1. **超时与诊断链路**：修复 `idleTimedOut` 未置 `timedOut` 导致误判 `failed` 的 P0 缺陷；动态读取 `DSH_DEFAULT_TIMEOUT_SEC` 等 5 个环境变量（移除 Zod 写死默认值）；5s 静默探针改为异步化并新增基于子树 CPU 活跃度的防误杀确认；任务单新增时间预算、2 次失败熔断与“首次通过即退出”止损条款；`dsh` 非零瞬退且 0 改动时跳过无效 `verify_cmds` 并报告退出码。
2. **门禁精度与安全边界**：`gatekeeper.ts` 统一以 Git 根目录做快照与比对再映射回 `workspace_dir`，子目录派单不再错位且强制拦截跨兄弟包修改；修复 `allowed_paths: ["tests/**"]` 击穿 `protect_existing_tests` 的漏洞，补全 Python/Go/Android/Kotlin 测试 glob 与 3 轮+返工继承链；补检空仓库 `git add` 暂存文件；支持超时但门禁全过时标黄降级为 `warn`（`timed_out: true`）；修复中文 Windows `cmd.exe` GBK 输出乱码并注入 `PYTHONUTF8=1`；`dsh_read_diff` 防护符号链接逃逸与 `.gitignore` 敏感文件。
3. **并发锁、流式日志与进程回收**：`tryAcquire` 改为硬链接原子锁并保护 0 字节写入窗口；`readLog` 真正流式统计行数并设置 `MAX_LOG_BYTES = 400_000` 字节上限；新增 `DSH_MAX_RETAINED_RUNS`（默认 200）自动清理旧目录；`dsh_wait` 识别跨进程崩溃态；`dsh_explore` 感知同仓写锁降级误报；修复 `stdin` EOF 与信号退出时进程树回收及 MCP 进度 `total` 透传。
4. **看板与 SOP 升级**：修复 `dashboard.ts` 兜底刷新空指针短路、`showLog` 竞态与 `.badge-muted` 样式，`task-card.ts` 支持 `running` 态刷新实时日志；`DSH_IDLE_TIMEOUT_SEC` 升至 `360`，并更新 `rules/AGENTS.md` 与 `skills/dsh-delegate/SKILL.md` 派单纪律。

### v1.3.0（2026-12-02）按仓库分锁与多仓并发

将互斥锁从全局单锁升级为按 Git 仓库根目录分锁，支持多窗口跨仓库并行派单：

1. **按仓库根目录分锁**：锁文件迁移至 `${PLUGIN_DATA}/locks/<16位sha256>.lock.json`，通过 `normalizeWorkspacePath` 与 `resolveLockScopeDir`（`git rev-parse --show-toplevel`）归一化，确保同仓及子目录严格互斥、不同仓库可真正并发，并自动清理已失效的遗留 `lock.json`。
2. **可选并发上限与跨进程精确等待**：新增 `DSH_MAX_CONCURRENT`（默认 `0` 不限）；`index.ts` 将单槽 `activeTaskId` 改为 `activeLocks: Map<string, string>`；`dsh_wait` 跨进程轮询改用 `findLockByTaskId`，不再受他仓锁干扰；`newTaskId()` 随机后缀扩至 6 位 hex。
3. **看板与测试**：看板展示 `BUSY · N 个仓库运行中` 与各仓任务详情；新增 `tests/per-workspace-lock.test.ts`（总计 86 条单测 + 45 项冒烟检查全部通过）。

### v1.2.0（2026-11-29）修复与加固

解决 Windows 上连续出现 `timeout` 与闭环失效的根因：

1. **解除 Windows ACL 阻塞**：新增 `DSH_PERMISSION_MODE` 环境变量（`workspace-write` / `danger-full-access` / `read-only`），
   部署配置默认 `danger-full-access`，使 dsh 可在工作区内执行 `pytest` / `gradlew` 自检自修；`dsh_explore` 恒为 `read-only`。
2. **超时与返工效率**：默认总超时 180s → **420s**（单次上限 600 → 900），配合 `wait_sec`（默认 140s）+ `dsh_wait` 安全接续；
   `timeout` 且 stdout 为空时，`worker_summary` 改取 **stderr 尾部**（含 `...(tail)` 标记）而非开头引导语；
   反幻觉提示词（禁止臆测“隐藏测试”/双命名兼容垫片）；返工时任务单自动并入上一轮 `touched_files`（含 `[NEW]` 标记）。
3. **并发、锁与门禁**：模块级单变量 `activeChildPid` → `activePids: Set<number>`，消除后台 `dsh_execute` 与并发 `dsh_explore`
   之间的 PID 跟踪竞态；`LOCK_GRACE_SEC` 180s → **600s** 并在锁过期计算中计入 `verify_cmds` 预留时间；
   返工时上一轮**新建**的测试文件不再被 `protect_existing_tests` 误拦。
4. **UI 与前端类型盲区**：修复 `task-card.ts` 无效的 3 参 `document.createElement('summary', …)`；
   `dsh_wait` 加载卡片回退显示 `task_id`；看板展示 `permission_mode` 与每次派单的 `门禁 x/y`；
   新增 `tsconfig.ui.json`，`npm run typecheck` / `npm run build` 显式校验 `src/ui/**/*.ts`。
5. **SOP 收紧**：`rules/AGENTS.md` 与 `skills/dsh-delegate/SKILL.md` 约束单次派单粒度（1–3 个文件 / ≤ 400 行）与 `timeout` 后增量返工策略。
6. **桌面宿主适配**：Windows `.cmd` shim 指向 `app.asar` 内部脚本时不再误判为无效 shim，直接以
   `ELECTRON_RUN_AS_NODE` 方式拉起真实入口。

### v1.0.0 初始版本

首个可部署版本：Git SHA-256 基线门禁、白名单/测试保护、MCP App 任务卡片与看板、隐藏日志工具。

## License

MIT

# 更新日志（CHANGELOG）

本文件记录 `antigravity-dsh-worker` 插件的版本变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [1.4.0] - 2026-12-03

基于 89 次真实运行历史审计与全面源码排查，治理 P0/P1/P2 缺陷并强化超时止损、Monorepo 门禁、安全边界与运行时稳定性。

### 修复

- **超时状态与动态配置（D-01, D-03）**：修复 `runHeadless` 触发静默超时时未置 `timedOut = true` 导致误判 `failed` 的缺陷；移除 `DshExecuteInputSchema.timeout_sec` 硬编码 `.default(420)`，改为 `resolveDefaultTimeoutSec` / `resolveDefaultWaitSec` / `resolveIdleTimeoutSec` / `resolveVerifyTimeoutSec` / `resolveMaxRetainedRuns` 动态读取环境变量。
- **Monorepo 子目录门禁基准与跨包拦截（D-02, D-08）**：`snapshotBaseline`、`computeChangeSet` 与 `probeWorkspaceSignature` 统一以 `git rev-parse --show-toplevel` 为基准并映射至 `workspace_dir` 坐标系，彻底消除子目录派单哈希错位；跨兄弟包修改（`../...`）即使 `allowed_paths` 为空也强制标为 `outside_allowed_paths`；空仓库（无 HEAD）补检 `git status` 暂存变更。
- **既有测试保护加固与返工链（D-05, D-06, D-07）**：`AllowedMatcher` 新增 `matchesExactFile`，修复目录 glob（如 `tests/**`）击穿 `protect_existing_tests` 的漏洞并对齐 rename 语义；`TEST_GLOBS` 补全 `test_*.py`、`*_test.py`、`*_test.go`、`**/tests/**`、`**/__test__/**`、`**/src/androidTest/**` 等；`Receipt` 新增 `retry_from_task_id` 与 `timed_out`，`collectRetryCreatedPaths` 沿返工链追溯（最多 10 跳），防止第 3 轮及以上返工误拦新建测试。
- **非零退出诊断、凭据注释与安全边界（D-15, D-16, D-20, D-22）**：`buildDeviations` 补充 `dsh` 非零退出码与 `spawnError` 诊断，且 0 改动非零退出时跳过无效 `verify_cmds`；`.credentials.yaml` 剔除行内 `#` 注释；`cmd-shell` 清洗控制字符与 `%` 展开注入；`readFileDiff` 校验 `realpathSync.native` 防止符号链接逃逸并拒绝读取 `.gitignore` 忽略文件；`runOneVerifyCommand` 支持 `win32` GBK/CP936 输出解码并注入 `PYTHONUTF8=1`。
- **原子锁、流式日志、跨进程崩溃与退出清理（D-09, D-10, D-11, D-12, D-13, D-17, D-19）**：`tryAcquire` 改为临时文件 + `linkSync` 原子创建并保护 0 字节写入窗口；`readLog` 改为 64 KiB 分块流式扫描并限制 `runGetRunLog` 负载在 400 KiB 字节上限内；`dsh_wait` 轮询中锁丢失且无 `receipt.json` 时返回 `status: 'failed'`；`dsh_explore` 感知同仓写锁并将违规提示降级为 `[NOTE: concurrent dsh_execute ...]`；`runOneVerifyCommand` 接入 `activePids` 与进程树隔离；监听 `stdin` `end`/`close` 并在退出/信号路径强制 `SIGKILL` 回收进程树；修正 `notifications/progress` 透传真实 `total: timeoutSec`。
- **前端看板与任务卡片（D-04, D-18）**：修复 `dashboard.ts` 500ms 兜底 `refresh()` 在首帧前因 `!refreshButton` 短路导致的永久白屏，增加防并发重入与 `showLog` 请求序列号防竞态，复用 `statusTone` 并补齐 `.badge-muted` 样式；`task-card.ts` 移除未使用变量、修复 `running`/`busy` 误显“没有检测到文件改动”，并为 `running` 态增加“刷新实时日志”按钮。

### 新增与变更

- **止损条款与超时降级 `warn`（D-14, D-21）**：任务单新增 `time_budget`、第 9 条 2 次失败熔断与第 10 条“首次通过即退出”止损条款；静默探针异步化并在强杀前进行子树 CPU 推进采样确认（最多顺延 2 次）；当 `dsh` 超时但 `!blocked`、配置了 `verify_cmds` 且全部通过、`touched_files > 0`、无越界且未改 HEAD 时，降级返回 `status: 'warn'` 并写入 `timed_out: true`。
- **数据目录轮转与配置调整**：新增 `StateStore.pruneOldRuns(maxRuns)` 与 `DSH_MAX_RETAINED_RUNS`（默认 `200`）；`mcp_config.json` 与代码默认 `DSH_IDLE_TIMEOUT_SEC` 调整为 `360`；更新 `rules/AGENTS.md`、`skills/dsh-delegate/SKILL.md`、`README.md`；版本号统一升级为 `1.4.0`。
- 新增回归测试套件 `tests/v1_4_timeout.test.ts`、`tests/v1_4_gatekeeper.test.ts`、`tests/v1_4_runtime.test.ts`。

## [1.3.0] - 2026-12-02

将任务互斥锁从全局单锁升级为按 Git 仓库根目录分锁，支持多窗口跨仓库并发执行 `dsh_execute`。

### 新增

- **按仓库目录分锁**：锁文件从 `${PLUGIN_DATA}/lock.json` 迁移至 `${PLUGIN_DATA}/locks/<16位sha256>.lock.json`。
  - 导出纯函数 `normalizeWorkspacePath`、`resolveLockScopeDir`、`workspaceLockKey`（含 Windows 大小写/尾部斜杠/符号链接归一与 `git rev-parse --show-toplevel` 归一）。
  - 不同仓库可真正并行执行 `dsh_execute`；同一仓库（含同 Git 仓下不同子目录）依然严格串行互斥。
- **可选并发上限 `DSH_MAX_CONCURRENT`**：`resolveMaxConcurrent()` 默认 `0`（不限制），设置为正整数时限制同时运行的仓库数，超限返回 `status: "busy"` 并列出占用任务 ID。
- **精确跨进程查锁**：`StateStore.findLockByTaskId()` 与 `StateStore.readAllLocks()`，`dsh_wait` 跨进程轮询不再受其他仓库锁干扰。
- **看板多锁展示**：`EnvironmentStatus` 新增 `locks: LockStatusEntry[]` 与 `max_concurrent`，`dashboard.ts` 展示 `BUSY · N 个仓库运行中` 及每条任务/PID/路径，`renderStatusText()` 逐条列出活跃锁。
- 新增单元测试 `tests/per-workspace-lock.test.ts`（覆盖跨仓并发、同仓/子目录互斥、Windows 路径归一、单仓僵尸锁自愈、`findLockByTaskId`、`maxConcurrent` 与端到端并发 `runExecute`）。

### 变更

- `index.ts`：进程级单槽 `activeTaskId` 改为 `activeLocks: Map<string, string>`（`task_id -> lock_scope_dir`），退出清理逐个释放各仓锁。
- `newTaskId()` 随机后缀从 4 位 hex 扩至 6 位 hex（`crypto.randomBytes(3)`），降低多窗口同秒派单碰撞风险。
- 自动清理遗留的已失效全局 `lock.json`（不误删活跃锁）。
- 版本号：`plugin.json` / `mcp-server/package.json` / MCP Server `SERVER_INFO` 统一为 `1.3.0`。

## [1.2.0] - 2026-11-29

修复 Windows 上连续出现 `timeout`、闭环失效与前端类型盲区问题的版本，并补入桌面宿主 `app.asar` 适配。

### 新增

- `DSH_PERMISSION_MODE` 环境变量：`workspace-write` / `danger-full-access` / `read-only`，默认 `workspace-write`；
  `mcp_config.json` 部署默认值改为 `danger-full-access`，使 `dsh_execute` 能在工作区内运行 `pytest` / `gradlew` 自检自修（`dsh_explore` 恒为 `read-only`）。
- `dsh_status` 与环境看板新增 `permission_mode` 展示；最近派单列表新增 `门禁 x/y` 统计。
- `mcp-server/tsconfig.ui.json`：独立校验 `src/ui/**/*.ts` 的前端 TypeScript 工程，`npm run typecheck` / `npm run build` 均接入。
- 新增单元测试 `tests/v1_2_fixes.test.ts`（14 条）与桌面宿主 `app.asar` shim 解析用例（1 条）。

### 变更

- 默认总超时 `180s` → `420s`（`DSH_DEFAULT_TIMEOUT_SEC`），单次 `timeout_sec` 上限 `600` → `900`。
- 默认静默超时 `180s` → `240s`（`DSH_IDLE_TIMEOUT_SEC`）；新增 `DSH_DEFAULT_WAIT_SEC`（默认 `140s`）。
- `LOCK_GRACE_SEC` `180s` → `600s`，并在锁过期计算中计入 `verify_cmds` 预留时间（`verify_budget_sec`）。
- `worker_summary` 在 stdout 为空时改取 **stderr 尾部** 600 字符（前缀 `...(tail)`），不再截取开头的模型加载/探索噪音。
- 任务单 Delivery rules 新增第 7、8 条：禁止臆测“隐藏测试”与双命名兼容垫片；编辑完成即可退出交由门禁跑 `verify_cmds`。
- 返工任务单并入上一轮 `touched_files`（最多 20 条，`NEW` 标记）与 `timeout` 断点续补提示。
- 返工时上一轮新建（`is_new`）的测试文件不再被 `protect_existing_tests` 误拦（`allowExistingTestPaths`）。
- `rules/AGENTS.md` 与 `skills/dsh-delegate/SKILL.md` 收紧派单 SOP：单次 1–3 个文件 / 预计 ≤ 400 行；`timeout` 后增量返工。
- 版本号：`plugin.json` / `mcp-server/package.json` / MCP Server `SERVER_INFO` 统一为 `1.2.0`。

### 修复

- 修复 `src/ui/task-card.ts` 无效的 3 参 `document.createElement('summary', '', '…')` 调用（改为 `el()` 辅助函数）。
- 修复 `dsh_wait` 触发加载卡片时无 `title` 的场景，标题回退显示 `正在等待后台任务：${task_id}`。
- 修复后台 `dsh_execute` 与并发 `dsh_explore` 之间的子进程跟踪竞态：模块级单变量 `activeChildPid` 改为 `activePids: Set<number>`，
  各任务只清理自己的 PID，退出清理遍历整个集合。
- 修复 Windows `.cmd` shim 指向 `app.asar` 内部脚本时被误判为无效 shim 的问题（Electron/asar 运行时可读，`fs.existsSync` 不可读）。
- 修复 UI `statusTone` 缺少 `running` 分支导致 RUNNING 卡片落到默认灰色调。

### 兼容性

- 仓库 v1.0.0 的 60 条单元测试未做删改，全部保持通过；合并后共 76 条单元测试（新增软等待 2 条 + V1.2 回归 14 条）+ 45 项 stdio 冒烟检查全部通过。
- 未设置 `DSH_PERMISSION_MODE`、未传 `verify_budget_sec` / `allowExistingTestPaths` 时行为与 v1.0.0 一致。

## [1.0.0] - 2026-11-28

### 新增

- 首个公开版本：把重活委派给本地 `dsh --profile headless`，由服务端确定性门禁验收
  （执行前 Git SHA-256 基线、真实改动集、`allowed_paths` 白名单、既有测试保护、`verify_cmds` 独立执行、HEAD 篡改检测）。
- 单任务互斥锁与僵尸锁自愈、`history.jsonl` 运行历史、`receipt.json` 结构化回执。
- MCP App 内联任务卡片 + 侧边栏/全局看板，完整日志由 App 专属隐藏工具按需拉取（0 额外模型 token）。

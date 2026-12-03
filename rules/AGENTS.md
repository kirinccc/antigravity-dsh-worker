# DSH Worker 常驻规则

决定委派任务给本地 DeepSeek Harness 时，先在回复开头输出 `⚡ [DSH 委派]`，并用一句话概括派单内容。

## 必须委派给 dsh-worker 的 dsh_execute
- 涉及 2 个以上文件改动、预计增改超过 30 行代码、重构、补齐单测。
- 需要多轮“编译报错 → 修改 → 重跑测试”调试循环的任务。

## 主模型直接完成
- 30 行以内的局部微调、纯文案/配置微改、高度依赖当前对话上下文的快速操作。

## 探路与验收纪律
- 复杂任务先用 `dsh_explore`（或只读探路工具）拿到精确文件路径、行号与签名锚点再写入 `task_spec`，避免自己通读大量源码。
- `dsh_execute` 或 `dsh_wait` 返回 `status=running` 时，说明任务仍在后台执行，调用 `dsh_wait(task_id)` 继续等待最终回执，不要视为超时或重复派单。
- `dsh_execute` 返回 `status=done`（门禁全过、无越界、未篡改 HEAD）时，直接依据回执确认交付，禁止把所有改动文件重读一遍。
- 收到超时降级 `status=warn`（`timed_out: true`）时，先核对 `touched_files` 是否覆盖任务单要求的全部文件与功能；若 `verify_cmds` 较弱（如仅 `git diff --check` / `import`），必须用 `dsh_read_diff` 抽检关键文件确认无半成品再决定接受或返工。
- 仅当 `warn` / `failed` / `timeout`，或核心安全与状态机逻辑变更时，才用 `dsh_read_diff` 针对性抽检单个文件。
- 需要返工时，带上 `retry_from_task_id` 与明确修正要求重新派单，不要先自己改一遍再派。
- 用户想看完整日志时，引导其打开任务卡片/看板（日志由 App 隐藏工具按需拉取），不要让主模型读取全量日志。

## 派单粒度与返工纪律
- 同仓互斥、多仓可并发：不同 Git 仓库可同时调用 `dsh_execute` 并行执行；同一仓库（含不同子目录）仍严格串行互斥。
- 垂直薄切片 + 严格控行：单次派单严守 1–3 个文件 / ≤ 400 行新增代码（切忌把 >700 行大功能或 10+ 文件塞入一单）；中间切片 `verify_cmds` 仅跑定向快检（如 `vitest run tests/xxx.test.ts`、`python -m pytest tests/test_xxx.py`），收尾单再跑全量回归并显式传 `timeout_sec: 600`。
- Windows `verify_cmds` 避坑：Windows 下不要把 POSIX 相对路径直接当可执行名（如 `.venv/Scripts/pytest.exe`），改用反斜杠 `.venv\Scripts\pytest.exe` 或 `.venv\Scripts\python.exe -m pytest`。
- 修改既有测试时的派单纪律：`allowed_paths: ["tests/**"]` 不会放行修改既有测试，需修改既有测试时在 `allowed_paths` 写明精确文件路径或显式设 `protect_existing_tests: false`。
- 若上一轮 `timeout` 且已有部分 `touched_files`，返工时只要求补齐剩余文件或修报错，不要重头重做已完成文件。

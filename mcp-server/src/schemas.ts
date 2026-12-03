/**
 * schemas.ts — Zod validation for tool inputs and the typed, hard-truncated
 * receipt contract returned to the model / MCP App.
 *
 * The model-facing result must stay small (spec: typically 250–500 tokens,
 * never above the 1 MiB CallToolResult cap), so every free-text field carries
 * an explicit character budget enforced by the helpers at the bottom.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Receipt types                                                               */
/* -------------------------------------------------------------------------- */

export const TASK_STATUSES = [
  'done',
  'warn',
  'failed',
  'blocked',
  'timeout',
  'busy',
  'running',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const OUT_OF_SCOPE_REASONS = [
  'outside_allowed_paths',
  'protected_existing_test',
  'renamed_away',
] as const;
export type OutOfScopeReason = (typeof OUT_OF_SCOPE_REASONS)[number];

export interface TouchedFile {
  /** POSIX-normalized path relative to the workspace root. */
  path: string;
  added: number;
  deleted: number;
  is_new: boolean;
  out_of_scope: boolean;
}

export interface OutOfScopeFile {
  path: string;
  reason: OutOfScopeReason;
}

export interface GateResult {
  cmd: string;
  passed: boolean;
  exit_code: number;
  duration_ms: number;
  /** ANSI-stripped tail, at most 15 lines / 800 chars. Empty when passed. */
  error_tail: string;
}

export interface Receipt {
  task_id: string;
  title: string;
  status: TaskStatus;
  duration_sec: number;
  head_changed: boolean;
  touched_files: TouchedFile[];
  out_of_scope_files: OutOfScopeFile[];
  gate_results: GateResult[];
  worker_summary: string;
  deviations_or_assumptions: string;
  log_path: string;
  retry_from_task_id?: string;
  timed_out?: boolean;
}

export interface HistoryEntry {
  task_id: string;
  title: string;
  status: TaskStatus;
  duration_sec: number;
  workspace_dir: string;
  finished_at: string;
  gate_passed: number;
  gate_total: number;
  touched_count: number;
  out_of_scope_count: number;
}

export interface EnvCheck {
  ok: boolean;
  detail: string;
}

export interface LockStatusEntry {
  busy: boolean;
  task_id?: string;
  pid?: number;
  workspace_dir?: string;
  lock_scope_dir?: string;
  started_at?: string;
  zombie?: boolean;
}

export interface EnvironmentStatus {
  /** dsh sandbox permission preset actually used for `dsh_execute` runs. */
  permission_mode?: string;
  dsh: {
    found: boolean;
    path: string;
    version: string;
    source: string;
    error?: string;
  };
  node: {
    version: string;
    ok: boolean;
    required: string;
  };
  api_key: {
    status: 'set' | 'missing';
    source: 'env' | 'credentials_file' | 'none';
  };
  base_url: {
    status: 'set' | 'missing';
  };
  lock: LockStatusEntry;
  /** All currently present workspace locks (active and uncleaned zombies). */
  locks: LockStatusEntry[];
  /** Configured maximum concurrent repositories (0 means unlimited). */
  max_concurrent?: number;
  data_dir: string;
  stats: RunStats;
  recent: HistoryEntry[];
}

export interface RunStats {
  total: number;
  done: number;
  warn: number;
  failed: number;
  timeout: number;
  blocked: number;
  gate_runs: number;
  gate_passed: number;
  /** Sum of the dsh execution time that the high-intelligence model did not spend. */
  total_duration_sec: number;
  last_run_at: string | null;
}

/* -------------------------------------------------------------------------- */
/* Character budgets (hard truncation, spec §4.4)                              */
/* -------------------------------------------------------------------------- */

export const WORKER_SUMMARY_MAX = 600;
export const DEVIATIONS_MAX = 300;
export const GATE_ERROR_TAIL_MAX_LINES = 15;
export const GATE_ERROR_TAIL_MAX_CHARS = 800;

export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max);
}

/* -------------------------------------------------------------------------- */
/* Tool input schemas                                                          */
/* -------------------------------------------------------------------------- */

const workspaceDir = z
  .string()
  .min(1)
  .describe('Absolute path of the target Git repository');

const taskIdSchema = z
  .string()
  .regex(/^[0-9A-Za-z_-]+$/, 'task_id may only contain [0-9a-zA-Z_-]')
  .max(120);

export const DshStatusInputSchema = z.object({});

export const DshExploreInputSchema = z.object({
  workspace_dir: workspaceDir,
  question: z.string().min(1),
  scope_paths: z.array(z.string()).optional().default([]),
  max_chars: z.number().int().min(200).max(8000).optional().default(1800),
  timeout_sec: z.number().int().min(10).max(600).optional().default(120),
});
export type DshExploreInput = z.infer<typeof DshExploreInputSchema>;

export const DshExecuteInputSchema = z.object({
  workspace_dir: workspaceDir,
  title: z.string().min(1).max(60),
  task_spec: z.string().min(1),
  allowed_paths: z.array(z.string()).optional().default([]),
  protect_existing_tests: z.boolean().optional().default(true),
  verify_cmds: z.array(z.string()).optional().default([]),
  timeout_sec: z.number().int().min(30).max(900).optional(),
  wait_sec: z.number().int().min(0).max(165).optional(),
  retry_from_task_id: taskIdSchema.optional(),
});
export type DshExecuteInput = z.infer<typeof DshExecuteInputSchema>;

export const DshWaitInputSchema = z.object({
  task_id: taskIdSchema,
  wait_sec: z.number().int().min(0).max(165).optional(),
});
export type DshWaitInput = z.infer<typeof DshWaitInputSchema>;

export const DshReadDiffInputSchema = z.object({
  workspace_dir: workspaceDir,
  file_path: z.string().min(1),
  max_lines: z.number().int().min(1).max(2000).optional().default(160),
});
export type DshReadDiffInput = z.infer<typeof DshReadDiffInputSchema>;

export const DshGetRunLogInputSchema = z.object({
  task_id: taskIdSchema,
  tail_lines: z.number().int().min(1).max(200000).optional().default(400),
  full: z.boolean().optional().default(false),
});

export const DshGetDashboardDataInputSchema = z.object({
  limit: z.number().int().min(1).max(50).optional().default(10),
});

/* -------------------------------------------------------------------------- */
/* JSON Schemas advertised through tools/list                                  */
/* -------------------------------------------------------------------------- */

const BASE = {
  type: 'object',
} as const;

export const JSON_SCHEMAS: Record<string, Record<string, unknown>> = {
  dsh_status: {
    ...BASE,
    properties: {},
    required: [],
  },
  dsh_explore: {
    ...BASE,
    properties: {
      workspace_dir: {
        type: 'string',
        description: 'Absolute path of the target Git repository.',
      },
      question: {
        type: 'string',
        description:
          'What to find out. Read-only exploration only: no edits, no write commands.',
      },
      scope_paths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional workspace-relative paths/globs to focus on (empty means whole repo).',
      },
      max_chars: {
        type: 'integer',
        default: 1800,
        minimum: 200,
        maximum: 8000,
        description: 'Hard cap on returned characters.',
      },
      timeout_sec: {
        type: 'integer',
        default: 120,
        minimum: 10,
        maximum: 600,
        description: 'Maximum wall-clock time for the read-only dsh run.',
      },
    },
    required: ['workspace_dir', 'question'],
  },
  dsh_execute: {
    ...BASE,
    properties: {
      workspace_dir: {
        type: 'string',
        description: 'Absolute path of the target Git repository.',
      },
      title: {
        type: 'string',
        description:
          'Short task title used for the card title and history (<= 60 characters).',
      },
      task_spec: {
        type: 'string',
        description:
          'Complete task specification (goal, interface contract, constraints, boundaries). The MCP server writes it to task_spec.md for dsh to read.',
      },
      allowed_paths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Relative paths/globs that may be modified or created (POSIX-normalized). Empty means: record changes but do not flag whitelist violations.',
      },
      protect_existing_tests: {
        type: 'boolean',
        default: true,
        description:
          'When true, modifying or deleting test files that existed before the run and are not explicitly allowed is flagged as out of scope. New test files are fine.',
      },
      verify_cmds: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Verification commands the MCP server runs itself after dsh exits (e.g. npm run typecheck, npm test).',
      },
      timeout_sec: {
        type: 'integer',
        default: 420,
        minimum: 30,
        maximum: 900,
        description: 'Maximum execution time in seconds; the whole process tree is killed on timeout.',
      },
      wait_sec: {
        type: 'integer',
        default: 140,
        minimum: 0,
        maximum: 165,
        description:
          'Soft wait ceiling in seconds (0-165, default 140) before returning status="running" so the MCP call never hits the host 3-minute hard timeout. The task keeps running in the background; call dsh_wait(task_id) to retrieve the final receipt.',
      },
      retry_from_task_id: {
        type: 'string',
        description:
          'Optional previous task_id when reworking: its failed gates and out-of-scope records are appended to task_spec.md.',
      },
    },
    required: ['workspace_dir', 'title', 'task_spec'],
  },
  dsh_wait: {
    ...BASE,
    properties: {
      task_id: {
        type: 'string',
        description: 'Task identifier returned by dsh_execute or dsh_status.',
      },
      wait_sec: {
        type: 'integer',
        default: 140,
        minimum: 0,
        maximum: 165,
        description:
          'Soft wait ceiling in seconds (0 = non-blocking check/fetch). Returns the final compact receipt once finished, or status="running" if still active.',
      },
    },
    required: ['task_id'],
  },
  dsh_read_diff: {
    ...BASE,
    properties: {
      workspace_dir: {
        type: 'string',
        description: 'Absolute path of the target Git repository.',
      },
      file_path: {
        type: 'string',
        description: 'Workspace-relative path of the single file to inspect.',
      },
      max_lines: {
        type: 'integer',
        default: 160,
        minimum: 1,
        maximum: 2000,
        description: 'Maximum diff lines to return.',
      },
    },
    required: ['workspace_dir', 'file_path'],
  },
  dsh_get_run_log: {
    ...BASE,
    properties: {
      task_id: { type: 'string', description: 'Run identifier.' },
      tail_lines: {
        type: 'integer',
        default: 400,
        minimum: 1,
        maximum: 200000,
        description: 'Number of trailing log lines (ignored when full=true).',
      },
      full: {
        type: 'boolean',
        default: false,
        description: 'Return the complete full.log instead of its tail.',
      },
    },
    required: ['task_id'],
  },
  dsh_get_dashboard_data: {
    ...BASE,
    properties: {
      limit: {
        type: 'integer',
        default: 10,
        minimum: 1,
        maximum: 50,
        description: 'Number of recent runs to include.',
      },
    },
    required: [],
  },
};

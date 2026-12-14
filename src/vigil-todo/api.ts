import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { apiKey, getApi } from "../shared/api/registry.js";
import type { Job } from "../shared/bg/types.js";
import type { Status, Task } from "./board/types.js";

export const VIGIL_TODO_API_KEY = apiKey("vigil-todo");

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string };

export interface CreateTaskInput {
  subject: string;
  description?: string;
  activeForm?: string;
  blockedBy?: number[];
  owner?: string;
  metadata?: Record<string, unknown>;
  verify?: { kind: "command"; command: string };
}

export interface StartJobInput {
  command: string;
  taskId?: number;
  label?: string;
  /** Per-job retry budget (0-20); 0 = never retry a failure. */
  retries?: number;
  /** true = a stale workspace may re-run this command; false = never; omit = only task.verify is re-run. */
  reverify?: boolean;
  /** Exit codes that are terminal for this job (replaces the global list; [] opts out). */
  nonRetryableExitCodes?: number[];
}

export interface VigilTodoApi {
  readonly version: 1;
  /** False after session_shutdown, /reload, or a todo-tool conflict. */
  isActive(): boolean;
  createTask(input: CreateTaskInput, ctx?: ExtensionContext): Promise<ApiResult<{ taskId: number; task: Task }>>;
  startJob(input: StartJobInput, ctx?: ExtensionContext): Promise<ApiResult<{ jobId: string; taskId: number }>>;
  list(opts?: { includeDeleted?: boolean; status?: Status }, ctx?: ExtensionContext): Promise<ApiResult<{ tasks: Task[]; jobs: Job[] }>>;
  killJob(jobId: string, ctx?: ExtensionContext): Promise<ApiResult<{ rootId: string; jobs: string[] }>>;
  /** Escape hatch: update/park/delete/clear/get through the same preflight + execute path. */
  todo(params: Record<string, unknown>, ctx?: ExtensionContext): Promise<unknown>;
}

export const getVigilTodoApi = (): VigilTodoApi | undefined => getApi<VigilTodoApi>("vigil-todo");

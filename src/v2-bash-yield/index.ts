/**
 * SoL-Pi v2 background/yield bash wrapper plugin for dsh.
 * Shadows the built-in `bash` tool per agent scope, yielding long-running
 * commands to the background and delivering completion notices on later tool results.
 */

import type {} from "@deepseek-ai/dsh-working-directory";
import type { Context, Volatile } from "@deepseek-ai/cordis";
import { KNOWN_SESSION_EVENT_TYPES } from "@deepseek-ai/dsh-session";
import { HarnessError, type ContentBlock } from "@deepseek-ai/dsh-llm";
import type { ShellExecRequest, ShellExecution, ShellRunResult } from "@deepseek-ai/dsh-shell";
import {
  defineTool,
  TOOL_ABORTED,
  ToolArgsError,
  type ToolDefinition,
  type ToolExecution,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { isAbsolute, sep } from "node:path";
import { defaultAgentDir, loadSolPiConfig } from "../config.js";
import { configValue, type ConfigSlot } from "../volatile.js";
import {
  CACHE_TTL_MS,
  CLAUDE_CODE_BASH_TIMEOUT_MS,
  DEFAULT_MAX_JOBS,
  GPU_CLAUDE_BASH_TIMEOUT_MS,
  isClaudeModel,
  yieldMsFor,
  yieldNote,
  yieldText,
  type ModelLike,
} from "./constants.js";
import {
  backgroundJobs,
  clip,
  DSH_EVENT_TYPE,
  jobText,
  type BackgroundJobsController,
  type BashDefinitionLike,
  type JobContext,
  type JobEntry,
} from "./jobs.js";

export const name = "sol-pi-v2-bash-yield";
export const inject = ["tools", "shell", "workingDirectory"];
export const BASH_YIELD_SERVICE = "solPiV2BashYield";
export const V2_BASH_YIELD_ENV = "SOLPI_V2_BASH_YIELD";

export interface Config {
  yieldMs: number;
  gpu: boolean;
  maxJobs: number;
}

export interface PluginConfig {
  yieldMs: Volatile<Config["yieldMs"]>;
  gpu: Volatile<Config["gpu"]>;
  maxJobs: Volatile<Config["maxJobs"]>;
}

export const Config: z<Partial<Config>, PluginConfig> = z.object({
  yieldMs: z.number().step(1).min(0).max(3_600_000).default(0)
    .description("Foreground wait override in milliseconds; 0 uses the model default (Claude 2m/10m with GPU, others 5m).")
    .volatile(),
  gpu: z.boolean().default(false)
    .description("Use the 10-minute Claude GPU foreground wait instead of 2 minutes.")
    .volatile(),
  maxJobs: z.number().step(1).min(1).max(1000).default(DEFAULT_MAX_JOBS)
    .description("Maximum simultaneously active background bash jobs before waiting for the command.")
    .volatile(),
});

export interface BashYieldService {
  readonly enabled: true;
  jobsFor(agent: unknown): BackgroundJobsController | undefined;
}

/** @deprecated Row `disabled` controls activation; kept for legacy SoL-Pi JSON diagnostics. */
export function bashYieldEnabled(
  configured: boolean | undefined,
  projectConfig: boolean,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (configured !== undefined) return configured === true;
  if (/^(1|true|yes|on)$/iu.test(env[V2_BASH_YIELD_ENV] ?? "")) return true;
  const fileConfig = loadSolPiConfig(process.cwd(), defaultAgentDir(), projectConfig);
  return fileConfig.v2BashYield === true;
}

interface BashToolArgs {
  command: string;
  description: string;
  timeoutMs?: number;
  workdir?: string;
  run_in_background?: boolean;
  sandbox_permissions?: string;
  justification?: string;
}

interface SandboxExecutionPolicy {
  mode: string;
  workspaceRoot?: string;
  [key: string]: unknown;
}

interface SandboxPolicyService {
  resolve(options: { session?: unknown }): SandboxExecutionPolicy | undefined;
}

interface ApprovalService {
  request(request: {
    agent: unknown;
    toolName: string;
    callId: unknown;
    reason: string;
    signal?: AbortSignal;
  }): Promise<"allowed-once" | "rejected" | "cancelled" | "unavailable">;
}

interface ShellEnvService {
  collect(exec: ToolExecution): Record<string, string> | undefined;
}

interface JobRegistryLike {
  start(spec: {
    kind: string;
    label: string;
    owner?: unknown;
    toolCall?: { callId: unknown; rootCallId: unknown };
    run: () => { done: Promise<unknown>; cancel?: (reason: string) => void };
  }): string;
  kill?(id: string, owner: unknown, reason: string): void;
  remove?(id: string, owner: unknown): void;
}

interface AgentLike {
  readonly id?: unknown;
  readonly ctx?: Context;
  readonly session?: {
    readonly id?: string;
    readonly header?: { readonly cwd?: string };
    snapshotEvents?(): readonly JobEntry[];
    append?(...args: unknown[]): unknown;
  };
  readonly model?: ModelLike;
}

interface AgentsService {
  list?(): readonly AgentLike[];
}

const ESCALATION_TARGETS = ["workspace-write", "danger-full-access"] as const;
const WIDER_MODES: Record<string, readonly string[]> = {
  "read-only": ["workspace-write", "danger-full-access"],
  "workspace-write": ["danger-full-access"],
};

function getService<T>(ctx: Context, key: string): T | undefined {
  const candidate = ctx as unknown as { get?: (service: string) => unknown };
  return typeof candidate.get === "function" ? (candidate.get(key) as T | undefined) : undefined;
}

function toolAborted(): HarnessError {
  return new HarnessError("Tool execution aborted", TOOL_ABORTED);
}

function resolveWorkdir(modelWorkdir: string | undefined, sessionCwd: string | undefined): string | undefined {
  if (modelWorkdir === undefined) return sessionCwd;
  if (sessionCwd !== undefined && !isAbsolute(modelWorkdir)) {
    return `${sessionCwd}${sep}${modelWorkdir}`;
  }
  return modelWorkdir;
}

function validateBashArgs(
  args: BashToolArgs,
  hasSandbox: boolean,
  effectiveMode: string | undefined,
): void {
  if (typeof args.command !== "string" || args.command.trim().length === 0) {
    throw new ToolArgsError(["invalid command: expected a non-empty string"]);
  }
  if (typeof args.description !== "string" || args.description.trim().length === 0) {
    throw new ToolArgsError(["invalid description: expected a non-empty string"]);
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new ToolArgsError([
      `invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`,
    ]);
  }
  if (!hasSandbox && (args.sandbox_permissions !== undefined || (args.justification ?? "").trim() !== "")) {
    throw new ToolArgsError([
      "sandbox_permissions and justification are not available in this composition (no sandboxing executor to escalate)",
    ]);
  }
  if (args.sandbox_permissions !== undefined && args.sandbox_permissions === effectiveMode) return;
  if (args.sandbox_permissions !== undefined && args.justification === undefined) {
    throw new ToolArgsError(["invalid escalation: sandbox_permissions requires a justification"]);
  }
  if (args.justification !== undefined && args.sandbox_permissions === undefined && args.justification.trim() !== "") {
    throw new ToolArgsError(["invalid escalation: justification is only valid together with sandbox_permissions"]);
  }
  if (args.justification !== undefined && args.sandbox_permissions !== undefined && args.justification.trim().length === 0) {
    throw new ToolArgsError(["invalid justification: expected a non-empty sentence"]);
  }
}

function streamText(output: { readonly text: string; readonly truncated?: boolean; readonly spillPath?: string }): string {
  if (!output.truncated) return output.text;
  const notice = `[output truncated; full output: ${output.spillPath ?? "(unavailable)"}]`;
  return output.text.length === 0 ? notice : `${output.text}\n${notice}`;
}

function renderForegroundResult(
  result: ShellRunResult & { stopped?: string },
  hasEscalation: boolean,
): string {
  const out = streamText(result.stdout);
  const err = streamText(result.stderr);
  let body = out;
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += `[stderr]\n${err}`;
  }
  if (body.length === 0) body = "(no output)";

  const markers: string[] = [];
  if (result.sandbox?.denied) {
    markers.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`);
    if (hasEscalation) {
      markers.push("Do not retry another way; request sandbox_permissions with a brief justification if needed.");
    }
  }
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`);
  if (result.stopped !== undefined) markers.push(`[stopped: ${result.stopped}]`);
  if (result.signal !== null) {
    markers.push(`[killed by signal: ${result.signal}]`);
  } else if (result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`);
  }
  if (markers.length === 0) return body;
  if (!body.endsWith("\n")) body += "\n";
  return body + markers.join("\n");
}

function canonicalBashResult(result: ShellRunResult, cwd: string) {
  return {
    cwd,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    timeoutMs: result.timeoutMs,
    stdout: {
      text: result.stdout.text,
      truncated: result.stdout.truncated ?? false,
      ...(result.stdout.spillPath !== undefined ? { spillPath: result.stdout.spillPath } : {}),
    },
    stderr: {
      text: result.stderr.text,
      truncated: result.stderr.truncated ?? false,
      ...(result.stderr.spillPath !== undefined ? { spillPath: result.stderr.spillPath } : {}),
    },
    ...(result.sandbox !== undefined ? { sandbox: result.sandbox } : {}),
  };
}

function bashDescription(gpu: boolean): string {
  return (
    "Execute a bash command (`bash -c`) and return its stdout/stderr. " +
    "Each call runs in a fresh shell; pass `workdir` instead of using `cd`. " +
    "Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. " +
    "Provide `description` before `command` in the arguments. " +
    yieldNote(gpu)
  );
}

/**
 * Create an agent-scoped session log adapter that writes to `agent.session` when
 * supported, falling back to an in-memory log when session persistence is unavailable.
 */
function createAgentJobSessionAdapter(
  ctx: Context,
  agent: AgentLike | undefined,
  settings: {
    yieldMs: () => number | undefined;
    gpu: () => boolean;
    maxJobs: () => number;
  },
): {
  controller: BackgroundJobsController;
  jobContext: () => JobContext;
} {
  const fallbackEntries: JobEntry[] = [];
  let seqCounter = 0;

  const snapshot = (): readonly JobEntry[] => {
    const session = agent?.session;
    if (session && typeof session.snapshotEvents === "function") {
      try {
        const events = session.snapshotEvents();
        if (fallbackEntries.length === 0) return events;
        return [...events, ...fallbackEntries];
      } catch {
        return fallbackEntries;
      }
    }
    return fallbackEntries;
  };

  const log = (data: Record<string, unknown>): boolean => {
    const session = agent?.session;
    if (session && typeof session.append === "function") {
      try {
        const beforeLen = session.snapshotEvents?.().length ?? 0;
        if (session.append.length <= 1) {
          session.append([{ type: DSH_EVENT_TYPE, data }]);
        } else {
          session.append(DSH_EVENT_TYPE, data);
        }
        const afterEvents = session.snapshotEvents?.();
        if (afterEvents && afterEvents.length > beforeLen) {
          return true;
        }
      } catch {
        // Fall through to in-memory degradation if session rejects custom events.
      }
    }
    fallbackEntries.push({
      id: `local-${++seqCounter}`,
      type: DSH_EVENT_TYPE,
      data,
    });
    return true;
  };

  const jobContext = (): JobContext => ({
    model: agent?.model,
    session: { snapshotEvents: snapshot },
  });

  const controller = backgroundJobs({
    log,
    waitFor: (model, jobCtx) => {
      const override = (jobCtx as { readonly __waitOverrideMs?: number } | undefined)?.__waitOverrideMs;
      const configured = settings.yieldMs();
      return override ?? configured ?? yieldMsFor(model, settings.gpu());
    },
    yieldText,
    maxJobs: () => settings.maxJobs(),
    warn: (_jobCtx, code, message) => {
      const logger = (ctx as unknown as { logger?: { warn(msg: string): void } }).logger;
      logger?.warn(`[${code}] ${message}`);
    },
  });

  return { controller, jobContext };
}

/**
 * Register the SoL-Pi v2 bash yield/background wrapper as a Cordis plugin.
 */
export function apply(ctx: Context, config: Partial<Config> | PluginConfig = {}): void {
  if (!KNOWN_SESSION_EVENT_TYPES.has(DSH_EVENT_TYPE)) {
    (KNOWN_SESSION_EVENT_TYPES as unknown as Set<string>).add(DSH_EVENT_TYPE);
  }

  const yieldMs = (): number | undefined => {
    const value = configValue(config.yieldMs as ConfigSlot<number>, 0);
    return value > 0 ? value : undefined;
  };
  const gpu = (): boolean => configValue(config.gpu as ConfigSlot<boolean>, false);
  const maxJobs = (): number => configValue(config.maxJobs as ConfigSlot<number>, DEFAULT_MAX_JOBS);
  const settings = { yieldMs, gpu, maxJobs };
  const defaultMode = (ctx.shell as unknown as { sandboxMode?: string }).sandboxMode;
  const escalationModes = defaultMode === undefined ? [] : ESCALATION_TARGETS;
  const sandboxPolicy = defaultMode === undefined ? undefined : getService<SandboxPolicyService>(ctx, "sandboxPolicy");

  const resolveSandboxPolicy = (exec: ToolExecution): SandboxExecutionPolicy | undefined =>
    sandboxPolicy?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session });

  const approveEscalation = async (
    requestedMode: string,
    justification: string,
    exec: ToolExecution,
    standing: SandboxExecutionPolicy | undefined,
  ): Promise<string> => {
    const effectiveMode = standing?.mode ?? defaultMode ?? "read-only";
    const allowed = WIDER_MODES[effectiveMode] ?? [];
    if (!allowed.includes(requestedMode)) {
      throw new ToolArgsError([
        `invalid escalation: ${requestedMode} is not wider than ${effectiveMode}`,
      ]);
    }
    const approver = getService<ApprovalService>(ctx, "approval");
    if (!approver) {
      throw new HarnessError("approval service unavailable for sandbox escalation", "APPROVAL_UNAVAILABLE");
    }
    const outcome = await approver.request({
      agent: exec.agent,
      toolName: "bash",
      callId: exec.callId,
      reason: justification,
      signal: exec.signal,
    });
    if (outcome !== "allowed-once") {
      throw new HarnessError(`sandbox escalation ${outcome}`, "APPROVAL_DENIED");
    }
    return requestedMode;
  };

  const createBashTool = (
    scopeCtx: Context,
    controller: BackgroundJobsController,
    getJobContext: () => JobContext,
  ): ToolDefinition => {
    const hasEscalation = escalationModes.length > 0;
    return defineTool({
      name: "bash",
      description: bashDescription(gpu()),
      parameters: {
        description: {
          type: "string",
          required: true,
          description:
            "Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI).",
        },
        command: { type: "string", required: true, description: "The bash command to execute." },
        timeoutMs: {
          type: "number",
          description:
            "Timeout in milliseconds. If omitted, long commands yield to the background after the configured wait.",
        },
        workdir: {
          type: "string",
          description: "Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.",
        },
        run_in_background: {
          type: "boolean",
          description: "Run in the background immediately and return a job id; completion output is delivered on a later tool result.",
        },
        ...(hasEscalation
          ? {
              sandbox_permissions: {
                type: "string" as const,
                enum: [...escalationModes],
                description: "Request wider sandbox permissions for a single command.",
              },
              justification: {
                type: "string" as const,
                description: "Required with sandbox_permissions: brief reason for the wider access.",
              },
            }
          : {}),
      },
      output: {
        schema: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              properties: {
                kind: { type: "string", required: true, const: "background" },
                jobId: { type: "string", required: true },
                cwd: { type: "string", required: true },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                kind: { type: "string", required: true, const: "promoted" },
                cwd: { type: "string", required: true },
                jobId: { type: "string", required: true },
                timeoutMs: { type: "number", required: true },
                output: { type: "string", required: true },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                kind: { type: "string", required: true, const: "foreground" },
                cwd: { type: "string", required: true },
                exitCode: { required: true, oneOf: [{ type: "integer" }, { type: "null" }] },
                signal: { required: true, oneOf: [{ type: "string" }, { type: "null" }] },
                timedOut: { type: "boolean", required: true },
                aborted: { type: "boolean", required: true },
                stopped: { type: "string" },
                timeoutMs: { type: "number", required: true },
                stdout: {
                  type: "object",
                  additionalProperties: false,
                  required: true,
                  properties: {
                    text: { type: "string", required: true },
                    truncated: { type: "boolean", required: true },
                    spillPath: { type: "string" },
                  },
                },
                stderr: {
                  type: "object",
                  additionalProperties: false,
                  required: true,
                  properties: {
                    text: { type: "string", required: true },
                    truncated: { type: "boolean", required: true },
                    spillPath: { type: "string" },
                  },
                },
                sandbox: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    mode: { type: "string", required: true },
                    denied: { type: "boolean", required: true },
                    enforcement: { type: "string" },
                    runnerFailed: { type: "boolean" },
                    remote: { type: "boolean" },
                  },
                },
              },
            },
          ],
        },
        render: (_args, value) => {
          const v = value as Record<string, any>;
          if (v.kind === "background") return [{ type: "text", text: `started background job ${v.jobId}` }];
          if (v.kind === "promoted") return [{ type: "text", text: String(v.output) }];
          return [{ type: "text", text: renderForegroundResult(v as ShellRunResult, hasEscalation) }];
        },
        presentationMeta: (_args, value) => ({ cwd: (value as { cwd: string }).cwd }),
      },
      host: "bound",
      async execute(rawArgs: unknown, exec: ToolRunContext) {
        const args = rawArgs as BashToolArgs;
        const standingPolicy = resolveSandboxPolicy(exec);
        validateBashArgs(args, hasEscalation, standingPolicy?.mode);

        const approvedMode =
          args.sandbox_permissions !== undefined && args.justification !== undefined
            ? await approveEscalation(args.sandbox_permissions, args.justification, exec, standingPolicy)
            : undefined;
        const policy =
          approvedMode === undefined
            ? standingPolicy
            : { ...(standingPolicy ?? {}), mode: approvedMode };

        if (exec.signal.aborted) throw toolAborted();

        const cwd =
          exec.agent === undefined
            ? undefined
            : await ctx.workingDirectory.ensure(exec.agent, exec.signal);
        const workdir = resolveWorkdir(args.workdir, cwd);
        const shellEnv = getService<ShellEnvService>(ctx, "shellEnv");
        const dshEnv = shellEnv?.collect(exec);

        const request: ShellExecRequest = {
          command: args.command,
          ...(workdir !== undefined ? { workdir } : {}),
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          onExpiry: "none",
          ...(dshEnv !== undefined ? { dshEnv: dshEnv as never } : {}),
          ...(policy !== undefined ? { sandboxPolicy: policy as never } : {}),
        };
        const spec = ctx.shell.resolve(request);
        const jobRegistry = getService<JobRegistryLike>(scopeCtx, "jobs") ?? getService<JobRegistryLike>(ctx, "jobs");

        if (args.run_in_background === true && jobRegistry) {
          let proc: ShellExecution | undefined;
          const jobAbort = new AbortController();
          const dshJobId = jobRegistry.start({
            kind: "bash",
            label: args.description,
            ...(exec.agent ? { owner: exec.agent.id } : {}),
            toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
            run: () => ({
              done: (async () => {
                proc = await ctx.shell.execute({ ...spec, signal: jobAbort.signal });
                return proc.result();
              })(),
              cancel: () => {
                jobAbort.abort();
                proc?.kill?.();
              },
            }),
          });
          return { kind: "background" as const, jobId: dshJobId, cwd: spec.workdir };
        }

        const effectiveWait =
          args.run_in_background === true
            ? 0
            : args.timeoutMs !== undefined
              ? args.timeoutMs
              : yieldMs() ?? yieldMsFor(exec.agent?.model as ModelLike | undefined, gpu());

        let proc: ShellExecution | undefined;
        const jobAbort = new AbortController();
        let dshJobId: string | undefined;
        let settledBeforeYield = false;
        let yielded = false;

        if (jobRegistry) {
          try {
            dshJobId = jobRegistry.start({
              kind: "bash",
              label: args.description,
              ...(exec.agent ? { owner: exec.agent.id } : {}),
              toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
              run: () => ({
                done: Promise.resolve(),
                cancel: () => {
                  jobAbort.abort();
                  proc?.kill?.();
                },
              }),
            });
          } catch {
            dshJobId = undefined;
          }
        }

        const innerDef: BashDefinitionLike = {
          async execute() {
            proc = await ctx.shell.execute({ ...spec, signal: jobAbort.signal });
            const shellResult = await proc.result();
            if (shellResult.aborted && !yielded) {
              throw toolAborted();
            }
            const rendered = renderForegroundResult(shellResult, hasEscalation);
            return {
              content: [{ type: "text", text: rendered }],
              details: { shellResult },
              structuredContent: {
                output: rendered,
                exit_code: shellResult.exitCode,
              },
            };
          },
        };

        const hasOverride = args.timeoutMs !== undefined || args.run_in_background === true;
        const jobCtx = hasOverride
          ? ({ ...getJobContext(), __waitOverrideMs: effectiveWait } as JobContext)
          : getJobContext();

        const result = await controller.execute(
          innerDef,
          String(exec.callId),
          { command: args.command },
          exec.signal,
          jobCtx,
          {
            ...(dshJobId ? { dshJobId } : {}),
            onAbort: () => {
              jobAbort.abort();
              proc?.kill?.();
              if (dshJobId && jobRegistry?.remove) {
                jobRegistry.kill?.(dshJobId, exec.agent?.id, "tool call aborted");
                jobRegistry.remove(dshJobId, exec.agent?.id);
              }
            },
            onYield: () => {
              yielded = true;
            },
            onComplete: () => {
              if (dshJobId && jobRegistry?.remove) {
                jobRegistry.remove(dshJobId, exec.agent?.id);
              }
            },
          },
        );

        const details = result.details as { job?: number; jobId?: string; shellResult?: ShellRunResult } | undefined;
        if (details?.job !== undefined) {
          if (args.run_in_background === true) {
            return {
              kind: "background" as const,
              jobId: details.jobId ?? String(details.job),
              cwd: spec.workdir,
            };
          }
          const text = (result.content ?? []).map((b) => b.text ?? "").join("\n");
          return {
            kind: "promoted" as const,
            cwd: spec.workdir,
            jobId: details.jobId ?? String(details.job),
            timeoutMs: effectiveWait,
            output: text,
          };
        }

        settledBeforeYield = true;
        if (settledBeforeYield && dshJobId && jobRegistry?.remove) {
          jobRegistry.remove(dshJobId, exec.agent?.id);
        }
        const shellResult = details?.shellResult;
        if (!shellResult) {
          throw new Error("bash-yield: missing shell result");
        }
        return {
          kind: "foreground" as const,
          ...canonicalBashResult(shellResult, spec.workdir),
        };
      },
    });
  };

  const fibers = new Map<object, { dispose(): Promise<void> }>();
  const controllers = new Map<object, BackgroundJobsController>();
  const rootKey = {};

  const registerNoticeHook = (
    targetCtx: Context,
    controller: BackgroundJobsController,
    jobContext: () => JobContext,
    agent?: AgentLike,
  ): void => {
    targetCtx.on("tools/post-execute", async (exec, result, next) => {
      if (agent !== undefined && exec.agent !== undefined && (exec.agent as unknown) !== agent) {
        return next();
      }
      const decision = await next();
      const currentContent =
        decision.kind === "block"
          ? decision.feedback
          : (decision.content ?? [...result.content]);
      const notice = controller.notices(
        {
          toolCallId: String(exec.callId),
          parentToolCallId: exec.parent ? String(exec.rootCallId) : undefined,
          content: currentContent as readonly { type: string; text?: string }[],
        },
        jobContext(),
      );
      if (!notice) return decision;
      const updatedContent = notice.content as ContentBlock[];
      if (decision.kind === "block") {
        return { ...decision, feedback: updatedContent };
      }
      return {
        kind: "accept" as const,
        content: updatedContent,
        ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
      };
    });
  };

  const attach = (agent: AgentLike): void => {
    if (fibers.has(agent) || !agent.ctx) return;
    const { controller, jobContext } = createAgentJobSessionAdapter(ctx, agent, settings);
    controllers.set(agent, controller);

    const fiber = agent.ctx.inject(["tools"], (scope) => {
      scope.tools.register(createBashTool(scope, controller, jobContext));
      registerNoticeHook(scope, controller, jobContext, agent);
    });

    fibers.set(agent, fiber as unknown as { dispose(): Promise<void> });
  };

  const detach = (agent: object): void => {
    const controller = controllers.get(agent);
    if (controller) {
      controllers.delete(agent);
      controller.dispose();
    }
    const fiber = fibers.get(agent);
    if (fiber === undefined) return;
    fibers.delete(agent);
    void fiber.dispose().catch(() => {});
  };

  ctx.on("agent/created", async ({ agent }) => {
    attach(agent as unknown as AgentLike);
    return undefined;
  });

  ctx.on("agent/disposed", ({ agent }) => {
    detach(agent as unknown as object);
  });

  const agents = getService<AgentsService>(ctx, "agents");
  if (agents === undefined) {
    const { controller, jobContext } = createAgentJobSessionAdapter(ctx, undefined, settings);
    controllers.set(rootKey, controller);
    ctx.tools.register(createBashTool(ctx, controller, jobContext));
    registerNoticeHook(ctx, controller, jobContext);
  } else {
    for (const agent of agents.list?.() ?? []) attach(agent);
  }

  const service: BashYieldService = {
    enabled: true,
    jobsFor: (agent) => controllers.get(agent as object) ?? controllers.get(rootKey),
  };
  if (typeof (ctx as unknown as { provide?: (name: string, value: unknown) => unknown }).provide === "function") {
    (ctx as unknown as { provide(name: string, value: unknown): unknown }).provide(BASH_YIELD_SERVICE, service);
  }

  ctx.effect(() => async () => {
    for (const controller of controllers.values()) {
      controller.dispose();
    }
    controllers.clear();
    const pending = [...fibers.values()];
    fibers.clear();
    await Promise.allSettled(pending.map((fiber) => fiber.dispose()));
  });
}

export {
  CACHE_TTL_MS,
  CLAUDE_CODE_BASH_TIMEOUT_MS,
  DEFAULT_MAX_JOBS,
  GPU_CLAUDE_BASH_TIMEOUT_MS,
  isClaudeModel,
  yieldMsFor,
  yieldNote,
  yieldText,
  type ModelLike,
};
export {
  backgroundJobs,
  clip,
  DSH_EVENT_TYPE,
  jobText,
  V2_CUSTOM_TYPE,
  type BackgroundJobsController,
  type BackgroundJobsOptions,
  type BashDefinitionLike,
  type BashExecutionResultLike,
  type ClockLike,
  type JobContext,
  type JobDelivery,
  type JobEndItem,
  type JobEntry,
  type JobResultRecord,
  type LiveJobs,
  type NoticeInput,
  type NoticeOutput,
  type TextBlockLike,
  type TrackedJobSummary,
} from "./jobs.js";

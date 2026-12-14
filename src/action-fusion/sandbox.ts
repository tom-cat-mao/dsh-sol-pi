import type { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import { ToolArgsError, type ToolExecution } from "@deepseek-ai/dsh-tools";

export const ESCALATION_TARGETS = ["workspace-write", "danger-full-access"] as const;

const WIDER_MODES: Record<string, readonly string[]> = {
  "read-only": ["workspace-write", "danger-full-access"],
  "workspace-write": ["danger-full-access"],
};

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

export function getService<T>(ctx: Context, name: string): T | undefined {
  const candidate = ctx as unknown as { get?: (key: string) => unknown };
  return typeof candidate.get === "function" ? (candidate.get(name) as T | undefined) : undefined;
}

export function sandboxMode(ctx: Context): string | undefined {
  const mode = (ctx.fs as unknown as { sandboxMode?: string }).sandboxMode;
  return typeof mode === "string" ? mode : undefined;
}

export function escalationModes(ctx: Context): readonly string[] {
  return sandboxMode(ctx) === undefined ? [] : ESCALATION_TARGETS;
}

export function sandboxSchemaFields(ctx: Context) {
  if (escalationModes(ctx).length === 0) return {};
  return {
    sandbox_permissions: {
      type: "string" as const,
      enum: [...ESCALATION_TARGETS],
      description:
        "The narrowest wider sandbox mode for a one-shot retry of the exact operation the sandbox just denied; the retry asks the user for approval.",
    },
    justification: {
      type: "string" as const,
      description:
        "Required with sandbox_permissions: one sentence for the user explaining why this exact file operation needs the wider access. Use the language of the user's current request.",
    },
  };
}

interface EscalationArgs {
  sandbox_permissions?: string;
  justification?: string;
}

function validateEscalationArgs(mode: string | undefined, justification: string | undefined): void {
  if (mode !== undefined && justification === undefined) {
    throw new ToolArgsError(["invalid escalation: sandbox_permissions requires a justification"]);
  }
  if (justification !== undefined && mode === undefined) {
    throw new ToolArgsError(["invalid escalation: justification is only valid together with sandbox_permissions"]);
  }
  if (justification !== undefined && justification.trim().length === 0) {
    throw new ToolArgsError(["invalid justification: expected a non-empty sentence"]);
  }
}

export async function resolveMutationPolicy(
  ctx: Context,
  toolName: string,
  args: EscalationArgs,
  exec: ToolExecution,
): Promise<SandboxExecutionPolicy | undefined> {
  const defaultMode = sandboxMode(ctx);
  if (defaultMode === undefined) {
    if (args.sandbox_permissions !== undefined || (args.justification ?? "").trim() !== "") {
      throw new ToolArgsError([
        "sandbox_permissions and justification are not available in this composition (no sandboxing filesystem to escalate)",
      ]);
    }
    return undefined;
  }
  const policyService = getService<SandboxPolicyService>(ctx, "sandboxPolicy");
  if (policyService === undefined) {
    throw new Error("sol-pi action-fusion: the mounted filesystem confines but ctx.sandboxPolicy is missing");
  }
  const standing = policyService.resolve(exec.agent === undefined ? {} : { session: exec.agent.session });
  if (standing === undefined) return undefined;
  if (args.sandbox_permissions !== undefined && args.sandbox_permissions === standing.mode) return standing;
  const justification =
    args.sandbox_permissions === undefined && args.justification?.trim() === "" ? undefined : args.justification;
  validateEscalationArgs(args.sandbox_permissions, justification);
  if (args.sandbox_permissions === undefined || justification === undefined) return standing;
  const requested = args.sandbox_permissions;
  if (requested === standing.mode || (WIDER_MODES[requested] ?? []).includes(standing.mode)) return standing;
  if (!(WIDER_MODES[standing.mode] ?? []).includes(requested)) {
    throw new HarnessError(
      `unsupported sandbox escalation from "${standing.mode}" to "${requested}"`,
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    );
  }
  const approver = getService<ApprovalService>(ctx, "approval");
  if (approver === undefined) {
    throw new HarnessError(
      `sandbox escalation to "${requested}" requires approval, but no approval service is composed`,
      "SANDBOX_ESCALATION_UNAVAILABLE",
    );
  }
  if (exec.agent === undefined) {
    throw new HarnessError(
      `sandbox escalation to "${requested}" requires approval, but the call has no agent to route it through`,
      "SANDBOX_ESCALATION_UNAVAILABLE",
    );
  }
  const outcome = await approver.request({
    agent: exec.agent,
    toolName,
    callId: exec.callId,
    reason: `escalate sandbox to ${requested}: ${justification}`,
    signal: exec.signal,
  });
  if (outcome === "allowed-once") return { ...standing, mode: requested };
  if (outcome === "rejected") {
    throw new HarnessError(
      `the user rejected escalating this operation to "${requested}"; it stays denied, so stop and explain instead of working around it`,
      "SANDBOX_ESCALATION_REJECTED",
    );
  }
  if (outcome === "cancelled") {
    exec.signal?.throwIfAborted();
    throw new HarnessError(
      `approval for escalating to "${requested}" was cancelled`,
      "SANDBOX_ESCALATION_CANCELLED",
    );
  }
  throw new HarnessError(
    `sandbox escalation to "${requested}" requires approval, but no approval channel is available`,
    "SANDBOX_ESCALATION_UNAVAILABLE",
  );
}

export function mapMutationError(
  error: unknown,
  policy: SandboxExecutionPolicy | undefined,
  displayPath: string,
): unknown {
  if (!(error instanceof FsError)) return error;
  if (error.code === "FS_SANDBOX_DENIED") {
    const mode = policy?.mode ?? "workspace-write";
    return new FsError(
      `[sandbox: file access denied under ${mode} mode]\n[escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`,
      "FS_SANDBOX_DENIED",
      { cause: error },
    );
  }
  return remediateFsError(error, displayPath);
}

export function remediateFsError(error: unknown, displayPath: string): unknown {
  if (!(error instanceof FsError)) return error;
  if (error.code === "FS_NOT_OBSERVED") {
    return new FsError(
      `cannot modify "${displayPath}": file has not been read — read the file, then retry`,
      error.code,
      { cause: error },
    );
  }
  if (error.code === "FS_STALE_VERSION") {
    return new FsError(`${error.message} — re-read the file, then retry`, error.code, { cause: error });
  }
  return error;
}

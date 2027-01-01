/**
 * Timeout constants and model-visible yield/notice formatting ported from SoL-Pi v2.
 */

export const CLAUDE_CODE_BASH_TIMEOUT_MS = 120_000;
export const GPU_CLAUDE_BASH_TIMEOUT_MS = 600_000;
export const CACHE_TTL_MS = 300_000;
export const DEFAULT_MAX_JOBS = 64;

export interface ModelLike {
  readonly api?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly id?: string;
  current?(): { readonly provider?: string; readonly model?: string } | undefined;
}

/** Determine whether the active model belongs to the Claude / Anthropic family. */
export function isClaudeModel(model: ModelLike | undefined): boolean {
  if (!model) return false;
  if (model.api === "anthropic-messages") return true;
  const resolved = typeof model.current === "function" ? model.current() : undefined;
  const provider = (resolved?.provider ?? model.provider ?? "").toLowerCase();
  const modelId = (resolved?.model ?? model.model ?? model.id ?? "").toLowerCase();
  return provider.includes("anthropic") || modelId.includes("claude");
}

/** Return the foreground wait budget in milliseconds for the given model and GPU flag. */
export function yieldMsFor(model: ModelLike | undefined, gpu = false): number {
  return isClaudeModel(model)
    ? (gpu ? GPU_CLAUDE_BASH_TIMEOUT_MS : CLAUDE_CODE_BASH_TIMEOUT_MS)
    : CACHE_TTL_MS;
}

/** Tool description suffix explaining background yield behavior to the model. */
export function yieldNote(gpu = false): string {
  const claudeMinutes = (gpu ? GPU_CLAUDE_BASH_TIMEOUT_MS : CLAUDE_CODE_BASH_TIMEOUT_MS) / 60_000;
  const otherMinutes = CACHE_TTL_MS / 60_000;
  return `A command still running after ${claudeMinutes} minutes on Claude models (${otherMinutes} on other models) goes on in the background and you get control again; its output and exit code are added to a later tool result when it ends.`;
}

export const YIELD_NOTE = yieldNote();

/** Model-facing text returned when a command exceeds the wait budget and continues in the background. */
export function yieldText(
  minutes: number,
  job: number,
  pid?: number | null,
  dshJobId?: string,
): string {
  const pidHint =
    typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1
      ? ` To stop its shell while it is running: kill -TERM ${pid}`
      : "";
  const jobHint = dshJobId ? ` (job id: ${dshJobId})` : "";
  return (
    `The command is still running after ${minutes} minutes, so it goes on in the background as job ${job}${jobHint} and you have control again. ` +
    "Its output and exit code are added to a later tool result when it ends. " +
    `Keep working on other steps; wait for it (for example with sleep) only if your next step needs its result.${pidHint}`
  );
}

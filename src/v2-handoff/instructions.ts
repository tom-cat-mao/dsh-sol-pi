/*
 * Self-contained pure logic from SoL-Pi v2 (v2/pi/lib/policy.js, v2/pi/lib/session.js,
 * v2/pi/lib/savings.js, v2/pi/lib/summarizer.js, v2/pi/extension.js, commit 79550de), MIT.
 */
import { CACHE_TTL_MS, obj } from "./policy.js";

export {
  bare, cacheCold, carryUsd, classifyCall, cmdKey, commandLines, compactionText, cutGate, cutPriceFloor,
  editedFiles, estTokens, failureLedger, fileKeepMaxChars, hasGpu, hasImage, keptUse, labeledTranscript,
  loopTurns, planAnchor, pricesOf, prefixOf, recentImages, recentResults, rereadsPerCut, requestUsd,
  resultText, retouchShare, runStats, scanEvents, segments, SUMMARY_ONLY_SYSTEM, SUMMARY_SYSTEM,
  tailOf, tailOptions, tailPriceUsd, tok, toolCallsOf, touches, tsOf, turnSpan, turnTokens,
  unambiguousCommand, GPU_DEVICES, CACHE_TTL_MS, REREAD_PRIOR,
} from "./policy.js";
export type { CutGateResult, Prices, RunStats, ScanEvent } from "./policy.js";

export const JUDGE_INSTRUCTIONS = `You decide when a coding agent may hand its next steps to a cheaper model.

So far the agent has worked on a strong, expensive model. If you approve, a much cheaper and weaker model takes over the same
session: it sees the whole conversation, the same files and the same tools. The hand-off is not final: the cheaper model's work
is checked every 10 steps, and the strong model comes back as soon as it is stuck or its results get worse. So
judge the next steps, not the whole task. A step on the cheaper model costs a small fraction of a step on the strong model; a
hard step on the cheaper model loses quality, because it is worse at hard reasoning.

Approve when the next steps carry out something already decided, for example:
- running, repeating or checking experiments, tests or evaluations, and reading their results;
- trying parameter values or variants of a change that already works;
- applying an established fix to more cases, small edits, cleaning up, or writing the report.

Keep the strong model when the next step itself needs hard reasoning:
- designing or choosing an approach, or comparing approaches;
- debugging a failure whose cause is not clear, a regression or wrong results;
- a new algorithm, a non-trivial refactor, or careful reasoning about correctness or performance;
- writing or repairing a proof or a mathematical argument.

Reply with one JSON object and nothing else:
{"handoff": true or false, "phase": "<a short phrase naming the current phase>", "reason": "<one or two sentences>"}`;

export const RETURN_INSTRUCTIONS = `You decide when a coding agent should give its work back from a cheaper model to the strong model.

The agent started on a strong, expensive model, which handed the work to a much cheaper and weaker model. If you approve, the
strong model takes the work back and continues. Keeping the cheaper model saves cost; the strong model is needed when the
cheaper model cannot make progress on its own.

Give the work back when:
- the cheaper model is stuck: the same error or failing check keeps coming back, or its recent attempts made no progress;
- its results got worse, or something broke for a reason that is not obvious;
- it starts writing or repairing a proof or a mathematical argument, which needs the strong model.

Otherwise keep the cheaper model, also when the work left is open-ended: while it makes progress, it goes on.

Reply with one JSON object and nothing else:
{"handback": true or false, "phase": "<a short phrase naming the current phase>", "reason": "<one or two sentences>"}`;

export const CLAUDE_RETURN_INSTRUCTIONS = `You decide when a coding agent should give its work back from a cheaper model to the strong model.

The agent started on a strong, expensive model, which handed the work to a much cheaper and weaker model for routine steps. If
you approve, the strong model takes the work back and continues. Keeping the cheaper model saves cost; the strong model is
needed for hard steps and when the cheaper model cannot make progress on its own.

Give the work back when:
- the next step needs hard reasoning: designing or choosing an approach, a new algorithm or component, a non-trivial
  refactor, debugging a failure whose cause is not clear, careful reasoning about correctness or performance, or writing or
  repairing a proof or a mathematical argument;
- the cheaper model is stuck: the same error or failing check keeps coming back, or its recent attempts made no progress;
- its results got worse, or something broke for a reason that is not obvious.

Otherwise keep the cheaper model: while it carries out what is already decided (running and checking tests or evaluations,
applying an established fix, small edits), it goes on.

Reply with one JSON object and nothing else:
{"handback": true or false, "phase": "<a short phrase naming the current phase>", "reason": "<one or two sentences>"}`;

export const QUALITY_RULE =
  "deciding what to keep, submit or change when the choice trades quality, exactness or looks for speed, size or cost, or judging whether results or images are good enough";

export const measuredInstructions = (text: string): string =>
  text
    .replace(
      "- writing or repairing a proof or a mathematical argument.\n",
      `- writing or repairing a proof or a mathematical argument;\n- ${QUALITY_RULE}.\n`,
    )
    .replace(
      "- it starts writing or repairing a proof or a mathematical argument, which needs the strong model.\n",
      `- it starts writing or repairing a proof or a mathematical argument, which needs the strong model;\n- the next step is ${QUALITY_RULE}.\n`,
    )
    .replace(
      "- its results got worse, or something broke for a reason that is not obvious.\n",
      `- its results got worse, or something broke for a reason that is not obvious;\n- the next step is ${QUALITY_RULE}.\n`,
    );

export const HANDBACK_NOTE_SYSTEM = `You write a hand-off note for a coding agent. A cheaper model worked on the task for a while; the stronger model now
takes the work back. It will not see the cheaper model's steps below, only your note. Write:
1. Done: what was changed or run (files, commands) and the results actually observed (tests, errors, measurements), quoting
   numbers and error messages exactly.
2. State: where the work stands now.
3. Open: what is unfinished, failed or still unclear.
4. Unverified: anything the cheaper model claimed or assumed without checking.
Report only what the steps show; do not propose a new plan. Plain text, at most 300 words.`;

export const NO_NOTE =
  "No hand-off note could be written. Check the files and the output of your own commands to see what changed since your last turn.";
export const NOTE_HEAD =
  "[Hand-off note. A cheaper model worked on the task since your last turn; its steps are not shown. Before you build on this note, check it against the files and the output of your own commands, and redo what does not hold.]";
export const CHEAP_NOTE =
  "You have taken over this session from a stronger model, because the next steps were judged routine. Keep working toward the task's goal from where the work stands: carry out the next steps, check each result, and go on to the next useful step. Do not end your turn to report progress or to ask what to do next; end it only when the whole task is done or you cannot make further progress. The stronger model takes the work back when it is needed.";
export const REVIEW_NOTE =
  "[A cheaper model did the last steps and has ended its turn. Before the work ends, review it yourself: check the current files and outputs against the task (run the checks that matter and look at the images or results they produce), fix or redo what does not hold, and end your turn only when the task is done.]";
export const JUDGE_IMAGES = 4;
export const NOTE_IMAGES = 2;
export const imageRule = (back: boolean, n: number): string =>
  `IMAGES: the ${n === 1 ? "most recent image" : `${n} most recent images`} from the tool results above ${n === 1 ? "is" : "are"} attached, oldest first. ${
    back
      ? "Give the work back when they show that the results do not match what the task asks for, even if the checks pass."
      : "Keep the strong model when they show that the results do not yet match what the task asks for."
  }`;
export const MEASURED_CHEAP_NOTE =
  " Also end your turn before a step that would trade quality, exactness or looks for speed, size or cost, or decide what to keep or submit: the stronger model decides those.";

export const CLAUDE_CODE_BASH_TIMEOUT_MS = 120_000;
export const GPU_CLAUDE_BASH_TIMEOUT_MS = 600_000;
export const yieldMsFor = (model: any, gpu = false): number =>
  model?.api === "anthropic-messages"
    ? gpu
      ? GPU_CLAUDE_BASH_TIMEOUT_MS
      : CLAUDE_CODE_BASH_TIMEOUT_MS
    : CACHE_TTL_MS;
export const yieldNote = (gpu = false): string =>
  `A command still running after ${(gpu ? GPU_CLAUDE_BASH_TIMEOUT_MS : CLAUDE_CODE_BASH_TIMEOUT_MS) / 60000} minutes on Claude models (${CACHE_TTL_MS / 60000} on other models) goes on in the background and you get control again; its output and exit code are added to a later tool result when it ends.`;
export const YIELD_NOTE = yieldNote();
export const yieldText = (minutes: number, n: number, pid?: number): string =>
  `The command is still running after ${minutes} minutes, so it goes on in the background as job ${n} and you have control again. Its output and exit code are added to a later tool result when it ends. Keep working on other steps; wait for it (for example with sleep) only if your next step needs its result.${
    Number.isSafeInteger(pid) && (pid as number) > 1 ? ` To stop its shell while it is running: kill -TERM ${pid}` : ""
  }`;

/** {handoff | handback, phase, reason} from the judge's reply, or null when it is not usable. */
export function parseDecision(
  text: string,
  key: "handoff" | "handback" = "handoff",
): { handoff?: boolean; handback?: boolean; phase: string; reason: string } | null {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  let v: any;
  try {
    v = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!obj(v) || typeof v[key] !== "boolean") return null;
  return {
    [key]: v[key],
    phase: String(v.phase ?? "").slice(0, 200),
    reason: String(v.reason ?? "").slice(0, 1000),
  };
}

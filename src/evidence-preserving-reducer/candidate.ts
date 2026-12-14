import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { recordValue } from "./config.js";

const THEN_RUN_SUCCEEDED = "[then_run:succeeded]";
const THEN_RUN_FAILED = "[then_run:failed]";
const EXIT_STATUS_LINE = /(?:^|\n)(?:Command exited with code (-?\d+)|\[exit code: (-?\d+)\])\s*$/u;

export interface ReducibleToolResult {
  readonly command: string;
  readonly body: string;
  readonly exitFailed: boolean | undefined;
  readonly projectReceipt: (receipt: string) => ContentBlock[];
}

export interface ReducerCandidateInput {
  readonly toolName: string;
  readonly input: unknown;
  readonly content: readonly ContentBlock[];
  readonly isError: boolean;
  readonly value?: unknown;
}

function textContent(content: readonly ContentBlock[]): string {
  return content
    .filter((item): item is Extract<ContentBlock, { type: "text" }> => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

export function detailsFullOutputPath(details: unknown): string | undefined {
  const value = recordValue(details, "fullOutputPath");
  return typeof value === "string" ? value : undefined;
}

function inlineExitFailed(inline: string): boolean | undefined {
  const match = inline.match(EXIT_STATUS_LINE);
  if (!match) return undefined;
  const code = Number(match[1] ?? match[2]);
  return code !== 0;
}

function structuredExitFailed(value: unknown): boolean | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.exitCode === "number") return record.exitCode !== 0;
  if (record.timedOut === true || record.aborted === true) return true;
  return undefined;
}

function firstIndex(left: number, right: number): number {
  return left < 0 ? right : right < 0 ? left : Math.min(left, right);
}

export function reducibleToolResult(input: ReducerCandidateInput): ReducibleToolResult | undefined {
  if (input.toolName === "bash") {
    const command = recordValue(input.input, "command");
    if (typeof command !== "string" || !command) return undefined;
    const inline = textContent(input.content);
    return {
      command,
      body: inline,
      exitFailed: structuredExitFailed(input.value) ?? inlineExitFailed(inline),
      projectReceipt: (receipt) => [{ type: "text", text: receipt }],
    };
  }
  if (input.toolName !== "write" && input.toolName !== "edit") return undefined;
  const thenRun = recordValue(input.input, "then_run");
  const commandValue = recordValue(thenRun, "command");
  if (typeof commandValue !== "string" || !commandValue) return undefined;
  for (let index = 0; index < input.content.length; index++) {
    const block = input.content[index];
    if (!block || block.type !== "text") continue;
    const markerIndex = firstIndex(block.text.indexOf(THEN_RUN_SUCCEEDED), block.text.indexOf(THEN_RUN_FAILED));
    if (markerIndex < 0) continue;
    const marker = block.text.startsWith(THEN_RUN_FAILED, markerIndex) ? THEN_RUN_FAILED : THEN_RUN_SUCCEEDED;
    const suffixStart = markerIndex + marker.length;
    const suffix = block.text.slice(suffixStart);
    const separator = suffix.match(/^(?:\r?\n)+/u)?.[0] ?? "\n";
    const inline = suffix.slice(separator === "\n" && !suffix.startsWith("\n") ? 0 : separator.length);
    return {
      command: commandValue,
      body: inline,
      exitFailed: marker === THEN_RUN_FAILED || inlineExitFailed(inline) === true,
      projectReceipt: (receipt) =>
        input.content.map((content, contentIndex) =>
          contentIndex === index && content.type === "text"
            ? { ...content, text: `${content.text.slice(0, suffixStart)}${separator}${receipt}` }
            : content,
        ),
    };
  }
  return undefined;
}

// The one wrapper every tool call goes through: ownership (the call belongs to the running turn), abort, step cards,
// and redaction of what reaches the model and the page. Tools only do their own work.
import { type Tool, type ToolSet, tool } from 'ai';
import { type HostTool, ToolError, type ToolOutcome, type TurnScope, textOutcome } from './host-tool.ts';
import { usesBrowser } from './registry.ts';

/** What the model receives for a tool's result (the SDK's ToolResultOutput). */
export type ToolResultOutput = Awaited<ReturnType<NonNullable<Tool['toModelOutput']>>>;

export const TURN_ENDED = 'Not run: this turn has already ended.';
export const STOPPED = 'Not run: the user stopped the task.';

export async function runTool(
  hostTool: HostTool,
  input: unknown,
  callId: string,
  scope: TurnScope,
): Promise<ToolOutcome> {
  if (!scope.current()) return textOutcome(false, TURN_ENDED, 'cancelled');
  scope.cards.start(callId, hostTool.name, input);
  if (usesBrowser(hostTool.name)) scope.markBrowserUsed();
  let outcome: ToolOutcome;
  try {
    outcome = scope.signal.aborted
      ? textOutcome(false, STOPPED, 'cancelled')
      : await hostTool.execute(input, { callId, scope });
  } catch (error) {
    outcome = textOutcome(false, error instanceof ToolError ? error.message : `${hostTool.name} failed.`);
  }
  if (scope.signal.aborted && outcome.success) outcome = { ...outcome, status: 'cancelled' };
  const redacted: ToolOutcome = {
    ...outcome,
    content: outcome.content.map(part =>
      part.type === 'text' ? { ...part, text: scope.redactor.text(part.text) } : part,
    ),
  };
  const text = redacted.content.find(part => part.type === 'text')?.text;
  scope.cards.finish(callId, hostTool.name, {
    success: redacted.success,
    status: redacted.status ?? (redacted.success ? 'done' : 'error'),
    ...(text ? { text } : {}),
    ...(redacted.thumbnail ? { thumbnail: redacted.thumbnail } : {}),
    ...(redacted.report ? { report: redacted.report } : {}),
    ...(redacted.detail ? { detail: redacted.detail } : {}),
  });
  // The picture, the report and the detail are the card's (cleaned there); the model reads the text.
  const { thumbnail: _card, report: _report, detail: _detail, ...forModel } = redacted;
  return forModel;
}

/** What the model receives for a tool outcome. */
export function modelOutput(outcome: ToolOutcome): ToolResultOutput {
  const only = outcome.content.length === 1 ? outcome.content[0] : undefined;
  if (only?.type === 'text')
    return outcome.success ? { type: 'text', value: only.text } : { type: 'error-text', value: only.text };
  return {
    type: 'content',
    value: outcome.content.map(part =>
      part.type === 'text'
        ? { type: 'text' as const, text: part.text }
        : { type: 'file' as const, data: { type: 'data' as const, data: part.base64 }, mediaType: part.mediaType },
    ),
  };
}

/** The AI SDK tools for one turn. */
export function toolSet(tools: readonly HostTool[], scope: TurnScope): ToolSet {
  const set: Record<string, Tool> = {};
  for (const hostTool of tools)
    set[hostTool.name] = tool({
      description: hostTool.description,
      inputSchema: hostTool.inputSchema,
      execute: (input: unknown, { toolCallId }: { toolCallId: string }) => runTool(hostTool, input, toolCallId, scope),
      toModelOutput: ({ output }: { output: ToolOutcome }) => modelOutput(output),
    });
  return set;
}

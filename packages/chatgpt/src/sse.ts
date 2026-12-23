// The backend answers every Responses request as a server-sent event stream. A call that asked for one JSON answer
// (the AI SDK's generateText) gets the stream read here and turned back into that answer: the response object of
// the last response.completed (or response.incomplete) event, as the non-streaming API would have sent it. Codex reads
// the output items from their response.output_item.done events, not from response.completed, so when the finished
// response comes without its output, the items those events carried stand in for it.

/** One event's data, parsed; undefined for [DONE], comments and anything that is not JSON. */
function eventData(block: string): Record<string, unknown> | undefined {
  const data = block
    .split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart())
    .join('\n');
  if (!data || data === '[DONE]') return undefined;
  try {
    const value: unknown = JSON.parse(data);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export type CollectedResponse =
  | { ok: true; response: Record<string, unknown> }
  | { ok: false; error: Record<string, unknown> };

/** Reads the whole stream: the finished response, or the error it ended with. */
export async function collectResponse(stream: ReadableStream<Uint8Array> | null): Promise<CollectedResponse> {
  if (!stream) return { ok: false, error: { message: 'The answer was empty.' } };
  const decoder = new TextDecoder();
  let buffer = '';
  let result: CollectedResponse | undefined;
  const items: unknown[] = [];
  const take = (block: string) => {
    const event = eventData(block);
    if (!event) return;
    const response = event.response as Record<string, unknown> | undefined;
    if (event.type === 'response.output_item.done' && event.item) items.push(event.item);
    else if ((event.type === 'response.completed' || event.type === 'response.incomplete') && response)
      result = { ok: true, response };
    else if (event.type === 'response.failed')
      result = { ok: false, error: (response?.error as Record<string, unknown> | undefined) ?? {} };
    else if (event.type === 'error') result = { ok: false, error: (event.error as Record<string, unknown>) ?? event };
  };
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.search(/\r?\n\r?\n/);
    while (end >= 0) {
      take(buffer.slice(0, end));
      buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '');
      end = buffer.search(/\r?\n\r?\n/);
    }
  }
  take(buffer + decoder.decode());
  if (result?.ok && items.length) {
    const { output } = result.response;
    if (!Array.isArray(output) || !output.length) result.response = { ...result.response, output: items };
  }
  return result ?? { ok: false, error: { message: 'The answer ended before it was finished.' } };
}

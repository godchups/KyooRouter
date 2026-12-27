export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

/** Incremental Server-Sent Events parser that tolerates arbitrary chunk boundaries. */
export async function* parseSse(
  chunks: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName: string | undefined;
  let dataLines: string[] = [];
  let eventId: string | undefined;

  function* dispatch(): Generator<SseEvent> {
    if (dataLines.length === 0) {
      eventName = undefined;
      return;
    }
    const event: SseEvent = { data: dataLines.join('\n') };
    if (eventName !== undefined) event.event = eventName;
    if (eventId !== undefined) event.id = eventId;
    yield event;
    eventName = undefined;
    dataLines = [];
  }

  function* processLine(rawLine: string): Generator<SseEvent> {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      yield* dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        eventName = value;
        break;
      case 'data':
        dataLines.push(value);
        break;
      case 'id':
        eventId = value;
        break;
      default:
        break;
    }
  }

  for await (const chunk of chunks) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      yield* processLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    yield* processLine(buffer);
  }
  yield* dispatch();
}

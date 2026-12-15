// Share only while in flight. Each route supplies its own map and a key
// describing the network and upstream(s). Never share a Response stream.
export function createPublicRuntimeReader<T>(copy?: (value: T) => T) {
  type Flight = { controller: AbortController; result: Promise<T>; readers: number };
  const pending = new Map<string, Flight>();
  return async function read(
    key: string,
    signal: AbortSignal | undefined,
    load: (signal: AbortSignal) => Promise<T>
  ) {
    signal?.throwIfAborted();
    let flight = pending.get(key);
    const joined = Boolean(flight);
    if (!flight) {
      const controller = new AbortController();
      const result = load(controller.signal).finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key);
      });
      flight = { controller, result, readers: 0 };
      pending.set(key, flight);
    }
    const entry = flight;
    entry.readers++;
    let leave: (() => void) | undefined;
    try {
      const value = signal
        ? await new Promise<T>((resolve, reject) => {
            leave = () => {
              if (--entry.readers === 0 && pending.get(key) === entry) {
                // A same-turn retry must not join a cancelled transport.
                pending.delete(key);
                entry.controller.abort();
              }
              reject(signal.reason);
            };
            entry.result.then(resolve, reject);
            if (signal.aborted) leave();
            else signal.addEventListener('abort', leave, { once: true });
          })
        : await entry.result;
      return joined && copy ? copy(value) : value;
    } finally {
      if (leave) signal?.removeEventListener('abort', leave);
    }
  };
}

// Include the headers and every body chunk in one attempt's deadline.
// Some transports ignore the fetch signal, particularly on late responses.
export async function readRuntimeText(
  url: string,
  init: Pick<RequestInit, 'headers' | 'redirect'>,
  parent: AbortSignal,
  timeoutMs: number,
  maxBytes = Infinity
) {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const timer = setTimeout(() => controller.abort(new Error('Runtime read timed out')), timeoutMs);
  const interrupted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

  const operation = (async () => {
    const response = await fetch(url, { ...init, method: 'GET', cache: 'no-store', signal });
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw signal.reason;
    }
    reader = response.body?.getReader();
    let bytes = 0;
    const decoder = new TextDecoder();
    let text = '';
    while (reader) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new Error('Runtime response exceeds limit');
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return { response, text };
  })();
  try {
    return await Promise.race([operation, interrupted]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

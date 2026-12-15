import type { NetworkKey } from './networks';

// Keep at most one pending or completed snapshot per network. A reset can
// invalidate an in-flight load without its completion restoring old state.
export function networkSnapshot<T>(
  ttlMs: number,
  load: (key: NetworkKey, signal: AbortSignal) => Promise<T>,
  failed: (value: T) => boolean,
  validUntil?: (value: T) => number,
  sourceVersion?: (key: NetworkKey) => string
) {
  type Entry = {
    result: Promise<T>;
    controller?: AbortController;
    readers: number;
    body?: T;
    observedAt: number;
    expiresAt: number;
    version: number;
    source?: string;
  };
  const entries = new Map<NetworkKey, Entry>();
  // Versions are local to this cache, independent of wall-clock precision.
  // Never rewind on reset or publish a superseded completion.
  let sequence = 0;
  const successful = new Map<NetworkKey, number>();
  function current(key: NetworkKey, now: number) {
    const entry = entries.get(key);
    if (!entry || now >= entry.observedAt) return entry;
    // The host clock moved behind this snapshot. Do not revive a future
    // price or failure when the clock catches up, even via a smaller view.
    entries.delete(key);
    successful.delete(key);
    return undefined;
  }
  // A request can leave a shared load without cancelling other readers.
  // Remove the last abandoned entry synchronously, before retries can join it.
  function subscribe(key: NetworkKey, entry: Entry, signal?: AbortSignal) {
    if (!entry.controller) return entry.result;
    entry.readers++;
    if (!signal) return entry.result; // This reader stays through settlement.
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        if (--entry.readers === 0 && entry.controller) {
          if (entries.get(key) === entry) entries.delete(key);
          entry.controller.abort();
        }
        reject(signal.reason);
      };
      entry.result.then(
        (value) => {
          signal.removeEventListener('abort', cancel);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', cancel);
          reject(error);
        }
      );
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    });
  }
  return {
    version(key: NetworkKey) {
      return entries.get(key)?.version ?? 0;
    },
    successfulVersion(key: NetworkKey) {
      return successful.get(key) ?? 0;
    },
    // A smaller view can have its own deadline. Never await an unrelated
    // read, and never let the projection outlive its source observation.
    completed(key: NetworkKey, projectionDeadline?: (body: T) => number) {
      const now = Date.now();
      const entry = current(key, now);
      if (!entry || entry.version !== successful.get(key) || entry.body === undefined) return;
      const until = projectionDeadline ? projectionDeadline(entry.body) : entry.expiresAt;
      return until > now ? entry.body : undefined;
    },
    async read(key: NetworkKey, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const now = Date.now();
      const cached = current(key, now);
      if (cached && cached.expiresAt > now && cached.source === sourceVersion?.(key)) {
        return { body: await subscribe(key, cached, signal), cache: 'hit' as const };
      }
      // load() may itself start a new source read. Capture its version
      // before awaiting so later reads cannot relabel this result.
      const controller = new AbortController();
      const result = load(key, controller.signal);
      const entry: Entry = {
        result,
        controller,
        readers: 0,
        observedAt: now,
        expiresAt: Infinity,
        version: ++sequence,
        source: sourceVersion?.(key),
      };
      entries.set(key, entry);
      // Cache publication belongs to the load, not its first subscriber.
      entry.result = result
        .then((body) => {
          entry.controller = undefined;
          // Briefly damp repeated failures, but allow a prompt recovery probe.
          const failure = failed(body);
          const completedAt = Date.now();
          if (completedAt < entry.observedAt) {
            if (entries.get(key) === entry) entries.delete(key);
            return body;
          }
          entry.observedAt = completedAt;
          entry.expiresAt = Math.min(
            completedAt + (failure ? 2000 : ttlMs),
            validUntil?.(body) ?? Infinity
          );
          if (!failure && entries.get(key) === entry) {
            entry.body = body;
            successful.set(key, entry.version);
          }
          return body;
        })
        .catch((error) => {
          entry.controller = undefined;
          if (entries.get(key) === entry) entries.delete(key);
          throw error;
        });
      return { body: await subscribe(key, entry, signal), cache: 'miss' as const };
    },
    reset() {
      entries.clear();
      successful.clear();
    },
  };
}

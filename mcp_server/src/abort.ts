import { AsyncLocalStorage } from "node:async_hooks";

const abortStorage = new AsyncLocalStorage<AbortSignal>();

/** Returns the AbortSignal bound to the active async execution turn, if any. */
export function currentAbortSignal(): AbortSignal | undefined {
  return abortStorage.getStore();
}

/** Combines multiple optional AbortSignals into a single signal without duplicating listeners. */
export function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const unique: AbortSignal[] = [];
  for (const s of signals) {
    if (s && !unique.includes(s)) unique.push(s);
  }
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return AbortSignal.any(unique);
}

/** Binds an AbortSignal across async awaits within `fn`, inheriting any outer signal. */
export function runWithAbortSignal<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const combined = combineAbortSignals(abortStorage.getStore(), signal);
  if (!combined) return fn();
  return abortStorage.run(combined, fn);
}

/** True when `err` represents an abort or timeout interruption from AbortSignal/execFile/fetch. */
export function isAbortLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return err.name === "AbortError" || err.name === "TimeoutError" || code === "ABORT_ERR";
}

/** Rejects promptly via `onAbort()` if `signal` aborts before `promise` settles. */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => Error,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(onAbort());
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", handleAbort);
    };
    const handleAbort = () => {
      cleanup();
      reject(onAbort());
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (val) => {
        cleanup();
        resolve(val);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

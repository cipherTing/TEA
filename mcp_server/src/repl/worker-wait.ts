// Each invocation owns a private id. Scheduling and evidence belong to the host.
export const WAIT_FOR_SOURCE = `
  const nowMs = SandboxDate.now;
  let waitSequence = 0;
  const isSafeInteger = Number.isSafeInteger;
  async function waitFor(select, options) {
    if (typeof select !== "function" || !options || typeof options !== "object" ||
        isArray(options) || objectKeys(options).some(k => k !== "timeoutMs") ||
        arguments.length !== 2) {
      throw invalidArgument("Expected waitFor(select, { timeoutMs })");
    }
    const timeout = options.timeoutMs;
    if (!isSafeInteger(timeout) || timeout < 1 || timeout > 600000) {
      throw invalidArgument("waitFor timeoutMs must be an integer from 1 to 600000");
    }

    const deadlineMs = nowMs() + timeout;
    const id = ++waitSequence;
    let started = false;
    let outcome = "timedOut";
    let errorCode, errorMessage;
    try {
      let snap = await rpcCall("waitFor", [{ kind: "start", id, deadlineMs, timeoutMs: timeout }]);
      started = true;
      while (snap !== null && nowMs() < deadlineMs) {
        const invalid = "waitFor requires a synchronous callback returning a node from the current snapshot or null";
        const result = bridge.query(() => synchronousResult(select(snap), invalid));
        if (result !== null && result !== undefined) {
          if (weakMapGet.call(nodeLinks, result)?.owner !== weakMapGet.call(snapshotState, snap).owner) {
            throw invalidArgument(invalid);
          }
          if (nowMs() >= deadlineMs) return null;
          outcome = "matched";
          return result;
        }
        if (nowMs() >= deadlineMs) break;
        snap = await rpcCall("waitFor", [{ kind: "poll", id }]);
      }
      return null;
    } catch (err) {
      outcome = "error";
      errorCode = "command_failed";
      errorMessage = "waitFor selector failed";
      try {
        bridge.query(() => {
          if (err?.code === "invalid_argument") errorCode = "invalid_argument";
          const message = err?.message;
          if (typeof message === "string") errorMessage = message.slice(0, 1024);
        });
      } catch {}
      throw err;
    } finally {
      if (started) {
        const finish = { kind: "finish", id, outcome, errorCode, errorMessage };
        if (outcome === "error") {
          // A closed session can reject finish while the original error is unwinding.
          try { await rpcCall("waitFor", [finish]); } catch {}
        } else {
          await rpcCall("waitFor", [finish]);
        }
      }
    }
  }
`;

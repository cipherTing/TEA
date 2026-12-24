// Each invocation owns a private id. Scheduling and evidence belong to the host.
export const WAIT_FOR_SOURCE = `
  const nowMs = SandboxDate.now;
  let waitSequence = 0;
  const isSafeInteger = Number.isSafeInteger;
  const ownKeys = Reflect.ownKeys;
  const hasOwn = SandboxObject.hasOwn;
  async function waitFor(select, options) {
    if (arguments.length !== 2 || typeof select !== "function" ||
        !options || typeof options !== "object" || isArray(options)) {
      throw invalidArgument("Expected waitFor(select, { timeoutMs, includeSnapshot? })");
    }
    const proto = objectGetPrototypeOf(options);
    if ((proto !== null && proto !== SandboxObject.prototype) ||
        ownKeys(options).some(k => k !== "timeoutMs" && k !== "includeSnapshot")) {
      throw invalidArgument("Expected a plain object with only timeoutMs and optional includeSnapshot");
    }
    const timeout = hasOwn(options, "timeoutMs") ? options.timeoutMs : undefined;
    if (!isSafeInteger(timeout) || timeout < 1 || timeout > 600000) {
      throw invalidArgument("waitFor timeoutMs must be an integer from 1 to 600000");
    }
    const includeSnapshot = hasOwn(options, "includeSnapshot") ? options.includeSnapshot : undefined;
    if (includeSnapshot !== undefined && typeof includeSnapshot !== "boolean") {
      throw invalidArgument("waitFor includeSnapshot must be a boolean");
    }

    const deadlineMs = nowMs() + timeout;
    const id = ++waitSequence;
    let started = false;
    let outcome = "timedOut";
    let node = null, lastSnap = null, savedPath = null;
    let errorCode, errorMessage;
    try {
      let snap = await rpcCall("waitFor", [{ kind: "start", id, deadlineMs, timeoutMs: timeout }]);
      started = true;
      while (snap !== null) {
        // The host accepted this frame even if the reply crossed the deadline in transit.
        lastSnap = snap;
        if (nowMs() >= deadlineMs) break;
        const invalid = "waitFor requires a synchronous callback returning a node from the current snapshot or null";
        const result = bridge.query(() => synchronousResult(select(snap), invalid));
        if (result !== null && result !== undefined) {
          if (weakMapGet.call(nodeLinks, result)?.owner !== weakMapGet.call(snapshotState, snap).owner) {
            throw invalidArgument(invalid);
          }
          if (nowMs() < deadlineMs) {
            outcome = "matched";
            node = result;
          }
          break;
        }
        if (nowMs() >= deadlineMs) break;
        snap = await rpcCall("waitFor", [{ kind: "poll", id }]);
      }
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
          savedPath = (await rpcCall("waitFor", [finish])).savedPath;
        }
      }
    }
    if (!includeSnapshot) return node;
    const snapshot = lastSnap === null ? null : finalizeSnapshotWithSavedPath(lastSnap, savedPath);
    return { node, snapshot };
  }
`;

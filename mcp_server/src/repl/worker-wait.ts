// Inserted into the same sandbox as UiTreeSnapshot. Only read timing goes over IPC.
export const WAIT_FOR_SOURCE = `
  const nowMs = SandboxDate.now;
  const isSafeInteger = Number.isSafeInteger;
  let selecting = false;
  async function waitFor(select, options) {
    if (typeof select !== "function" || !options || typeof options !== "object" ||
        isArray(options) || objectKeys(options).some(k => k !== "timeoutMs") ||
        arguments.length !== 2) {
      throw new SandboxTypeError("Expected waitFor(select, { timeoutMs })");
    }
    const timeout = options.timeoutMs;
    if (!isSafeInteger(timeout) || timeout < 1 || timeout > 600000) {
      throw new SandboxTypeError("waitFor timeoutMs must be an integer from 1 to 600000");
    }

    const start = nowMs();
    const deadlineMs = start + timeout;
    // Briefly pace read starts, not completions. A slow device never has overlapping reads.
    const interval = 100;
    const fastReads = 6;
    let nextReadMs = start;
    for (let i = 0; nowMs() < deadlineMs; i++) {
      const fast = i < fastReads && nextReadMs < start + interval * fastReads;
      const readAt = Math.max(nowMs(), nextReadMs);
      const snap = await rpcCall("waitFor", [fast ? { deadlineMs, nextReadMs } : { deadlineMs }]);
      if (snap === null || nowMs() >= deadlineMs) return null;
      nextReadMs = readAt + interval;
      let result;
      selecting = true;
      try { result = select(snap); }
      finally { selecting = false; }
      if (result === null || result === undefined) continue;
      if (weakMapGet.call(nodeLinks, result)?.owner !== weakMapGet.call(snapshotState, snap).owner) {
        throw new SandboxTypeError("waitFor requires a synchronous callback returning a node from the current snapshot or null");
      }
      return nowMs() < deadlineMs ? result : null;
    }
    return null;
  }
`;

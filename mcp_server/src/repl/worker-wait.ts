// Each invocation owns a private id. Scheduling and evidence belong to the host.
export const WAIT_FOR_SOURCE = `
  const nowMs = SandboxDate.now;
  let waitSequence = 0;
  const isSafeInteger = Number.isSafeInteger;
  const ownKeys = Reflect.ownKeys;
  const hasOwn = SandboxObject.hasOwn;
  const regexpSource = objectGetOwnPropertyDescriptor(SandboxRegExp.prototype, "source").get;
  async function waitFor(select, options) {
    if (arguments.length !== 2 || typeof select !== "function") {
      throw invalidArgument("Expected waitFor(select, { timeoutMs, includeSnapshot? })");
    }
    return runWait("waitFor", snap => {
      const invalid = "waitFor requires a synchronous callback returning a node from the current snapshot, null, undefined, or false";
      const node = synchronousResult(select(snap), invalid);
      if (node === false || node == null) return null;
      if (node === true) {
        throw invalidArgument(
          "waitFor callback returned boolean true; return a current-snapshot node instead (put negated checks before the node, e.g. !gone && target)",
        );
      }
      if (weakMapGet.call(nodeLinks, node)?.owner !== weakMapGet.call(snapshotState, snap).owner) {
        throw invalidArgument(invalid);
      }
      return node;
    }, options);
  }

  async function waitForPage(page, options) {
    const invalid = "Expected waitForPage(nonblank string or RegExp, { timeoutMs })";
    if (arguments.length !== 2) throw invalidArgument(invalid);
    let matches;
    if (typeof page === "string" && page.trim()) {
      matches = value => value.includes(page);
    } else if (page instanceof SandboxRegExp) {
      let pattern;
      // Check the RegExp brand and keep the caller's lastIndex untouched.
      try { pattern = new SandboxRegExp(regexpSource.call(page), page.flags); }
      catch { throw invalidArgument(invalid); }
      matches = value => {
        pattern.lastIndex = 0;
        return pattern.test(value);
      };
    } else throw invalidArgument(invalid);
    return runWait("waitForPage", snap =>
      typeof snap.page === "string" && matches(snap.page) ? snap : null, options);
  }

  async function runWait(method, select, options) {
    const byPage = method === "waitForPage";
    if (!options || typeof options !== "object" || isArray(options)) {
      throw invalidArgument(method + " options must be a plain object");
    }
    const proto = objectGetPrototypeOf(options);
    if ((proto !== null && proto !== SandboxObject.prototype) ||
        ownKeys(options).some(k => k !== "timeoutMs" && (byPage || k !== "includeSnapshot"))) {
      throw invalidArgument("Expected a plain object with only timeoutMs" + (byPage ? "" : " and optional includeSnapshot"));
    }
    const timeout = hasOwn(options, "timeoutMs") ? options.timeoutMs : undefined;
    if (!isSafeInteger(timeout) || timeout < 1 || timeout > 600000) {
      throw invalidArgument(method + " timeoutMs must be an integer from 1 to 600000");
    }
    const includeSnapshot = !byPage && hasOwn(options, "includeSnapshot") ? options.includeSnapshot : undefined;
    if (includeSnapshot !== undefined && typeof includeSnapshot !== "boolean") {
      throw invalidArgument("waitFor includeSnapshot must be a boolean");
    }

    const deadlineMs = nowMs() + timeout;
    const id = ++waitSequence;
    let started = false;
    let outcome = "timedOut";
    let selected = null, lastSnap = null, savedPath = null;
    let errorCode, errorMessage;
    try {
      let snap = await rpcCall(method, [{ kind: "start", id, deadlineMs, timeoutMs: timeout }]);
      started = true;
      while (snap !== null) {
        // The host accepted this frame even if the reply crossed the deadline in transit.
        lastSnap = snap;
        if (nowMs() >= deadlineMs) break;
        const result = bridge.query(() => select(snap));
        if (result !== null && result !== undefined) {
          if (nowMs() < deadlineMs) {
            outcome = "matched";
            selected = result;
          }
          break;
        }
        if (nowMs() >= deadlineMs) break;
        snap = await rpcCall(method, [{ kind: "poll", id }]);
      }
    } catch (err) {
      outcome = "error";
      errorCode = "command_failed";
      errorMessage = method + " selector failed";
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
          try { await rpcCall(method, [finish]); } catch {}
        } else {
          savedPath = (await rpcCall(method, [finish])).savedPath;
        }
      }
    }
    if (byPage) return selected === null ? null : finalizeSnapshotWithSavedPath(selected, savedPath);
    if (!includeSnapshot) return selected;
    const snapshot = lastSnap === null ? null : finalizeSnapshotWithSavedPath(lastSnap, savedPath);
    return { node: selected, snapshot };
  }
`;

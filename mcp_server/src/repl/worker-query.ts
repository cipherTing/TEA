// Evaluated inside the worker realm alongside the snapshot classes.
export const QUERY_SOURCE = `
  function compileStringCriterion(key, raw, mode) {
    if (typeof raw !== "string") throw new SandboxTypeError(key + " must be a string");
    const needle = raw.trim();
    if (!needle) throw new SandboxTypeError(key + " must be a non-empty string");
    if (mode === "regex") {
      let re;
      try { re = new SandboxRegExp(needle, "is"); }
      catch (err) { throw new SandboxTypeError(key + " is not a valid regex: " + String(err.message || err)); }
      return (actual) => typeof actual === "string" && re.test(actual.trim());
    }
    const lowered = needle.toLowerCase();
    return mode === "exact"
      ? (actual) => typeof actual === "string" && actual.trim().toLowerCase() === lowered
      : (actual) => typeof actual === "string" && actual.trim().toLowerCase().includes(lowered);
  }

  function synchronousResult(value, message) {
    if (typeof value?.then === "function") {
      if (value instanceof SandboxPromise) value.catch(() => undefined);
      throw invalidArgument(message);
    }
    return value;
  }

  function compileMatcher(matcher) {
    if (typeof matcher === "function") return (node) =>
      synchronousResult(matcher(node), "Tree predicates must be synchronous.");
    if (!matcher || typeof matcher !== "object" || isArray(matcher)) {
      throw new SandboxTypeError("matcher must be a function or query object");
    }
    const unknown = objectKeys(matcher).filter((k) => !allowedQuerySet.has(k));
    if (unknown.length > 0) {
      throw new SandboxTypeError("Unknown query key(s): " + unknown.join(", ") + ". Allowed keys: " + ALLOWED_QUERY_KEYS.join(", "));
    }
    let mode = "contains";
    if (matcher.matchMode !== undefined) {
      if (typeof matcher.matchMode !== "string" || !allowedModeSet.has(matcher.matchMode)) {
        throw new SandboxTypeError('matchMode must be "contains", "exact", or "regex"');
      }
      mode = matcher.matchMode;
    }
    const checks = [];
    const fieldMap = [["matchText", "text"], ["matchLabel", "label"], ["matchType", "tag"], ["matchId", "id"]];
    for (let i = 0; i < fieldMap.length; i += 1) {
      const [qKey, nKey] = fieldMap[i];
      if (matcher[qKey] !== undefined) {
        const fn = compileStringCriterion(qKey, matcher[qKey], mode);
        checks.push((n) => fn(n[nKey]));
      }
    }
    if (matcher.visible !== undefined) {
      if (typeof matcher.visible !== "boolean") throw new SandboxTypeError("visible must be a boolean");
      const want = matcher.visible;
      checks.push((n) => n.visible === want);
    }
    if (checks.length === 0) {
      throw new SandboxTypeError("query object must include at least one of: matchText, matchLabel, matchType, matchId, visible");
    }
    return (node) => checks.every((c) => c(node));
  }

  function walkRoots(roots, matcher, mode) {
    if (typeof matcher === "function" && !bridge.inQuery()) {
      return bridge.query(() => walkRoots(roots, matcher, mode));
    }
    const pred = compileMatcher(matcher);
    const matches = [];
    for (let r = 0; r < roots.length; r += 1) {
      const stack = [roots[r]];
      while (stack.length > 0) {
        const cur = stack.pop();
        const hit = Boolean(pred(cur));
        if (mode === "find" && hit) return cur;
        if (mode === "every" && !hit) return false;
        if (mode === "filter" && hit) matches.push(cur);
        for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);
      }
    }
    if (mode === "every") return true;
    return mode === "filter" ? matches : null;
  }

  function findByRef(roots, ref) {
    if (typeof ref !== "string" || !ref.startsWith("@")) return null;
    for (let r = 0; r < roots.length; r += 1) {
      const stack = [roots[r]];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (cur.ref === ref) return cur;
        for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);
      }
    }
    return null;
  }

  function attachQueryMethods(proto, getRoots) {
    proto.find = function find(m) { return walkRoots(getRoots(this), m, "find"); };
    proto.filter = function filter(m) { return walkRoots(getRoots(this), m, "filter"); };
    proto.some = function some(m) { return walkRoots(getRoots(this), m, "find") !== null; };
    proto.every = function every(m) { return walkRoots(getRoots(this), m, "every"); };
    proto.byRef = function byRef(ref) { return findByRef(getRoots(this), ref); };
  }

`;

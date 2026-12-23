import { WAIT_FOR_SOURCE } from "./worker-wait.js";

/**
 * Realm-isolated bootstrap evaluated inside `vm.runInContext` so EVERY object,
 * wrapper function, class, Promise, and Error exposed to `tea_run_code` belongs
 * exclusively to the sandbox realm (never leaking host `Function` constructors
 * or host prototypes). `bridge` stays closed over locally and is never exposed.
 */
export const SANDBOX_BOOTSTRAP_SOURCE = String.raw`(function bootstrapTeaSandbox(
  bridge,
  topMethods,
  mapMethods,
  matchModes,
) {
  "use strict";

  const SandboxObject = Object;
  const SandboxArray = Array;
  const SandboxPromise = Promise;
  const SandboxError = Error;
  const SandboxTypeError = TypeError;
  const SandboxEvalError = EvalError;
  const SandboxWeakMap = WeakMap;
  const SandboxDate = Date;
  const SandboxRegExp = RegExp;
  const SandboxMap = Map;
  const SandboxSet = Set;
  const SandboxUint8Array = Uint8Array;
  const SandboxArrayBuffer = ArrayBuffer;

  const objectCreate = SandboxObject.create;
  const objectFreeze = SandboxObject.freeze;
  const objectPreventExtensions = SandboxObject.preventExtensions;
  const objectKeys = SandboxObject.keys;
  const objectDefineProperty = SandboxObject.defineProperty;
  const objectGetPrototypeOf = SandboxObject.getPrototypeOf;
  const objectGetOwnPropertyNames = SandboxObject.getOwnPropertyNames;
  const objectGetOwnPropertyDescriptor = SandboxObject.getOwnPropertyDescriptor;
  const weakMapGet = SandboxWeakMap.prototype.get;
  const weakMapSet = SandboxWeakMap.prototype.set;
  const weakMapHas = SandboxWeakMap.prototype.has;
  const isArray = SandboxArray.isArray;
  const isFiniteNumber = Number.isFinite;
  const sandboxGlobal = globalThis;
  const def = (obj, key, val, enumerable = true) =>
    objectDefineProperty(obj, key, { value: val, writable: false, configurable: false, enumerable });
  const defData = (obj, key, val) =>
    objectDefineProperty(obj, key, { value: val, writable: true, enumerable: true, configurable: true });

  // Defense in depth on top of codeGeneration: { strings: false, wasm: false }.
  def(sandboxGlobal, "eval", function blockedEval() {
    throw new SandboxEvalError("eval() is disabled in tea_run_code");
  }, false);

  const screenshotMeta = new SandboxWeakMap();
  class ScreenshotHandle {
    constructor(data) {
      this.width = data.width;
      this.height = data.height;
      this.format = data.format;
      this.savedPath = data.savedPath;
      objectFreeze(this);
    }
  }

  function createSandboxError(name, message, code) {
    const err = new SandboxError(typeof message === "string" ? message : "RPC error");
    if (typeof name === "string" && name.length > 0) err.name = name;
    if (typeof code === "string" && code.length > 0) err.code = code;
    return err;
  }

  function cloneToSandbox(value, seen) {
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === "boolean" || t === "number" || t === "string" || t === "bigint") return value;
    if (t !== "object") return undefined;
    const memo = seen || new SandboxWeakMap();
    if (weakMapHas.call(memo, value)) return weakMapGet.call(memo, value);
    const tag = SandboxObject.prototype.toString.call(value);
    if (value instanceof SandboxDate || tag === "[object Date]") {
      return new SandboxDate(SandboxDate.prototype.getTime.call(value));
    }
    if (value instanceof SandboxRegExp || tag === "[object RegExp]") {
      return new SandboxRegExp(value.source, value.flags);
    }
    if (SandboxArrayBuffer.isView(value)) {
      const view = new SandboxUint8Array(value.buffer, value.byteOffset, value.byteLength);
      const copy = new SandboxUint8Array(view.byteLength);
      copy.set(view);
      return copy;
    }
    if (tag === "[object ArrayBuffer]") {
      const src = new SandboxUint8Array(value);
      const copy = new SandboxUint8Array(src.byteLength);
      copy.set(src);
      return copy.buffer;
    }
    if (tag === "[object Map]") {
      const outMap = new SandboxMap();
      weakMapSet.call(memo, value, outMap);
      value.forEach((v, k) => outMap.set(cloneToSandbox(k, memo), cloneToSandbox(v, memo)));
      return outMap;
    }
    if (tag === "[object Set]") {
      const outSet = new SandboxSet();
      weakMapSet.call(memo, value, outSet);
      value.forEach((v) => outSet.add(cloneToSandbox(v, memo)));
      return outSet;
    }
    if (isArray(value)) {
      const outArr = new SandboxArray(value.length);
      weakMapSet.call(memo, value, outArr);
      for (let i = 0; i < value.length; i += 1) {
        if (i in value) defData(outArr, i, cloneToSandbox(value[i], memo));
      }
      return outArr;
    }
    const outObj = objectCreate(objectGetPrototypeOf(value) === null ? null : SandboxObject.prototype);
    weakMapSet.call(memo, value, outObj);
    const keys = objectGetOwnPropertyNames(value);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const desc = objectGetOwnPropertyDescriptor(value, k);
      if (desc && desc.enumerable && "value" in desc) defData(outObj, k, cloneToSandbox(desc.value, memo));
    }
    return outObj;
  }

  // ---- Sandbox-realm Queryable UiTreeSnapshot (parsing/diffing via compiled bridge) ----
  const ALLOWED_QUERY_KEYS = ["matchText", "matchLabel", "matchType", "matchId", "matchMode", "visible"];
  const allowedQuerySet = new SandboxSet(ALLOWED_QUERY_KEYS);
  const allowedModeSet = new SandboxSet(matchModes);
  const snapshotState = new SandboxWeakMap();
  const nodeLinks = new SandboxWeakMap();

  function checkPoint(p) {
    if (!isArray(p) || p.length !== 2 || !isFiniteNumber(p[0]) || !isFiniteNumber(p[1])) {
      throw new SandboxTypeError("Expected a pair of finite numbers [x, y].");
    }
  }

  // Coordinates come from the shared host pixel calculation. Copy only primitives
  // into this realm, and keep derived properties out of the serialized snapshot.
  class Bounds {
    #brand;
    constructor(box, center) {
      this.left = box.left;
      this.top = box.top;
      this.right = box.right;
      this.bottom = box.bottom;
      this.width = box.right - box.left;
      this.height = box.bottom - box.top;
      this.center = center ? objectFreeze([center[0], center[1]]) : null;
      objectFreeze(this);
    }
    static is(value) { return value !== null && typeof value === "object" && #brand in value; }
    get corners() {
      return objectFreeze([objectFreeze([this.left, this.top]), objectFreeze([this.right, this.bottom])]);
    }
    point(offset) {
      checkPoint(offset);
      return this.center ? [this.center[0] + offset[0], this.center[1] + offset[1]] : null;
    }
    contains(p) {
      checkPoint(p);
      return this.left <= p[0] && p[0] < this.right && this.top <= p[1] && p[1] < this.bottom;
    }
  }
  objectFreeze(Bounds.prototype);
  objectFreeze(Bounds);

  function addVisionBounds(hit) {
    if (hit?.kind === "locate" && hit.ok && hit.present && hit.box && hit.center) {
      def(hit, "bounds", new Bounds(hit.box, [hit.center.x, hit.center.y]), false);
    }
  }

  function wrapVision(value) {
    const result = cloneToSandbox(value);
    if (result.kind === "locate") addVisionBounds(result);
    else for (const key of objectKeys(result)) addVisionBounds(result[key]);
    return result;
  }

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

  function compileMatcher(matcher) {
    if (typeof matcher === "function") return matcher;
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

  function UiNode(dto, parent, win, owner) {
    // Children are wrapped recursively below. Cloning the whole subtree here
    // would copy each descendant once for every ancestor.
    const keys = objectKeys(dto);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === "children") continue;
      const value = dto[key];
      if (key === "bounds") def(this, key, value ? new Bounds(value, value.center) : null);
      else if (key === "ref") def(this, key, value);
      else defData(this, key, cloneToSandbox(value));
    }
    const kids = [];
    if (isArray(dto.children)) {
      for (let i = 0; i < dto.children.length; i += 1) kids.push(new UiNode(dto.children[i], this, win, owner));
    }
    this.children = kids;
    // Keep absent refs absent, including after an attempted assignment.
    if (dto.ref === undefined) objectPreventExtensions(this);
    weakMapSet.call(nodeLinks, this, { parent, window: win, ref: dto.ref, owner });
  }
  // nodeLinks belongs to this REPL worker only. A reset discards the entire realm.
  function requireNodeRef(node) {
    const ref = weakMapGet.call(nodeLinks, node)?.ref;
    if (!ref) throw createSandboxError("Error", "[stale_element] Node has no usable reference.", "stale_element");
    return ref;
  }
  def(UiNode.prototype, "click", async function click(options) {
    return rpcCall("click", [{ kind: "node", ref: requireNodeRef(this), options }]);
  }, false);
  objectDefineProperty(UiNode.prototype, "parent", {
    enumerable: false, configurable: true, get() { return weakMapGet.call(nodeLinks, this).parent; },
  });
  objectDefineProperty(UiNode.prototype, "window", {
    enumerable: false, configurable: true, get() { return weakMapGet.call(nodeLinks, this).window; },
  });
  attachQueryMethods(UiNode.prototype, (self) => [self]);
  objectDefineProperty(UiNode.prototype, "closest", {
    value: function closest(m) {
      const pred = compileMatcher(m);
      for (let node = this; node !== null; node = weakMapGet.call(nodeLinks, node).parent) {
        if (pred(node)) return node;
      }
      return null;
    },
  });

  function UiWindow(dto, owner) {
    if (dto.id !== undefined) this.id = dto.id;
    this.type = dto.type;
    this.layer = dto.layer;
    def(this, "bounds", dto.bounds ? new Bounds(dto.bounds, dto.bounds.center) : null);
    this.focused = dto.focused;
    this.filtered = dto.filtered;
    const roots = [];
    for (let i = 0; i < dto.roots.length; i += 1) roots.push(new UiNode(dto.roots[i], null, this, owner));
    this.roots = roots;
  }
  attachQueryMethods(UiWindow.prototype, (self) => self.roots);

  function getParsedSnapshot(snap) {
    const st = weakMapGet.call(snapshotState, snap);
    if (!st.parsed) {
      let errMsg = null;
      const dto = bridge.parseTree(snap.tree, st.platform, (msg) => { errMsg = msg; });
      if (errMsg !== null) throw new SandboxTypeError(errMsg);
      const windows = [];
      const roots = [];
      if (dto.windows.length > 0) {
        for (let i = 0; i < dto.windows.length; i += 1) {
          const w = new UiWindow(dto.windows[i], st.owner);
          windows.push(w);
          for (let j = 0; j < w.roots.length; j += 1) roots.push(w.roots[j]);
        }
      } else {
        for (let i = 0; i < dto.roots.length; i += 1) roots.push(new UiNode(dto.roots[i], null, null, st.owner));
      }
      st.parsed = { width: dto.width, height: dto.height, rotation: dto.rotation, windows, roots };
    }
    return st.parsed;
  }

  function extractDiffInput(val) {
    if (typeof val === "string") return val;
    if (val && typeof val === "object" && typeof val.tree === "string") {
      return {
        tree: val.tree,
        app: typeof val.app === "string" ? val.app : null,
        page: typeof val.page === "string" ? val.page : null,
      };
    }
    return val;
  }

  function UiTreeSnapshot(fields, platform) {
    const cloned = cloneToSandbox(fields);
    const keys = objectGetOwnPropertyNames(cloned);
    for (let i = 0; i < keys.length; i += 1) defData(this, keys[i], cloned[keys[i]]);
    weakMapSet.call(snapshotState, this, { platform, parsed: null, owner: {} });
    objectFreeze(this);
  }
  attachQueryMethods(UiTreeSnapshot.prototype, (self) => getParsedSnapshot(self).roots);
  UiTreeSnapshot.prototype.diff = function diff(base) {
    let errMsg = null;
    const out = bridge.diffTree(extractDiffInput(base), extractDiffInput(this), (msg) => { errMsg = msg; });
    if (errMsg !== null) throw new SandboxTypeError(errMsg);
    return out;
  };
  for (const prop of ["width", "height", "rotation", "windows", "roots"]) {
    objectDefineProperty(UiTreeSnapshot.prototype, prop, {
      enumerable: false, configurable: true, get() { return getParsedSnapshot(this)[prop]; },
    });
  }

  function wrapScreenshot(rawValue, id, relPath) {
    const handle = new ScreenshotHandle(cloneToSandbox(rawValue));
    weakMapSet.call(screenshotMeta, handle, { id, relPath });
    return handle;
  }

  ${WAIT_FOR_SOURCE}

  function rpcCall(method, args) {
    if (selecting) throw new SandboxTypeError("waitFor callback must only query the snapshot");
    return new SandboxPromise((resolve, reject) => {
      if ((method === "scroll" || method === "swipe") && args[0] && typeof args[0] === "object") {
        // IPC drops inherited and non-enumerable fields. Only an omitted range
        // may turn into a full-screen gesture.
        const desc = objectGetOwnPropertyDescriptor(args[0], "within");
        if ("within" in args[0] && (!desc?.enumerable || !("value" in desc) || desc.value === undefined)) {
          throw createSandboxError("TypeError", "[invalid_argument] Provide a valid within target or omit within.", "invalid_argument");
        }
        if (weakMapHas.call(nodeLinks, desc?.value)) {
          args[0] = { ...args[0], within: requireNodeRef(desc.value) };
        } else if (Bounds.is(desc?.value)) {
          const { left, top, right, bottom } = desc.value;
          args[0] = { ...args[0], within: { left, top, right, bottom } };
        }
      } else if (method === "drag") {
        // Validate both endpoints before sending any part of the gesture.
        for (let i = 0; i < 2; i++) {
          if (weakMapHas.call(nodeLinks, args[i])) args[i] = requireNodeRef(args[i]);
        }
      }
      bridge.sendRpc(
        method,
        args,
        (kind, value, wireA, wireB) => {
          if (kind === "image") resolve(wrapScreenshot(value, wireA, wireB));
          else if (kind === "tree") resolve(new UiTreeSnapshot(value, wireA));
          else if (method === "fastFindByImage") resolve(wrapVision(value));
          else resolve(cloneToSandbox(value));
        },
        (name, message, code) => reject(createSandboxError(name, message, code)),
      );
    });
  }

  function click(point, options) {
    return rpcCall("click", [{ kind: "point", point, options }]);
  }

  const teaApi = objectCreate(null);
  for (let i = 0; i < topMethods.length; i += 1) {
    const m = topMethods[i];
    if (m === "click") def(teaApi, m, click);
    else if (m === "waitFor") def(teaApi, m, waitFor);
    else def(teaApi, m, function teaMethod(...args) { return rpcCall(m, args); });
  }
  const mapApi = objectCreate(null);
  for (let i = 0; i < mapMethods.length; i += 1) {
    const m = mapMethods[i];
    def(mapApi, m, function teaMapMethod(...args) { return rpcCall("map." + m, args); });
  }
  def(teaApi, "map", objectFreeze(mapApi));
  objectFreeze(teaApi);

  const inspectFn = function inspect(...values) { bridge.emitOutput(values, true); };
  const teaConsole = objectFreeze({
    log: (...args) => bridge.emitOutput(args, false),
    info: (...args) => bridge.emitOutput(args, false),
    debug: (...args) => bridge.emitOutput(args, false),
    dir: (...args) => bridge.emitOutput(args, false),
    table: (...args) => bridge.emitOutput(args, false),
    warn: (...args) => bridge.emitOutput(args, false),
    error: (...args) => bridge.emitOutput(args, false),
    trace: (...args) => {
      const stack = new SandboxError("Trace").stack || "";
      bridge.emitTrace(args, stack.split("\n").slice(1).join("\n"));
    },
  });

  function sandboxSetTimeout(fn, delay, ...args) {
    if (typeof fn !== "function") throw new SandboxTypeError("setTimeout requires a function callback.");
    const id = bridge.setTimer(fn, delay, args);
    if (id === null) throw new SandboxError("setTimeout cannot be called outside an active tea_run_code run.");
    return id;
  }
  function sandboxClearTimeout(id) {
    if (typeof id === "number") bridge.clearTimer(id);
  }

  def(sandboxGlobal, "tea", teaApi);
  def(sandboxGlobal, "inspect", inspectFn);
  def(sandboxGlobal, "setTimeout", sandboxSetTimeout);
  def(sandboxGlobal, "clearTimeout", sandboxClearTimeout);
  def(sandboxGlobal, "console", teaConsole);

  return {
    teaApi,
    inspectFn,
    readScreenshotMeta(val) {
      if (!val || typeof val !== "object") return null;
      return weakMapGet.call(screenshotMeta, val) || null;
    },
  };
})`;

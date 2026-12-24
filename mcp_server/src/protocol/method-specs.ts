import { z } from "zod/v4";
import {
  MapInspectOptionsSchema,
  MapOverviewOptionsSchema,
  MapRouteOptionsSchema,
} from "../map/params.js";
import {
  AppIdOnlyArgsSchema,
  ClickRequestSchema,
  DragOptionsSchema,
  DragTargetSchema,
  FastFindByImageArgsSchema,
  IosTypeTextArgsSchema,
  IsAccessibilityReadyArgsSchema,
  isIosPlatform,
  ListAppsOptionsSchema,
  NoArgsSchema,
  OpenAppArgsSchema,
  OpenUrlArgsSchema,
  PressKeyArgsSchema,
  ScrollOptionsSchema,
  SetClipboardArgsSchema,
  SleepArgsSchema,
  SwipeOptionsSchema,
  type TargetPlatform,
  TypeTextArgsSchema,
  UiTreeOptionsSchema,
  WaitForStepSchema,
  WaitTransientOptionsSchema,
} from "./schemas.js";

export type MethodTraceType = "action" | "observe" | "vision" | "map";
export type MethodCategory = "action" | "call" | "excluded";
export type MethodNamespace = "top" | "map";

export interface TeaMethodSpec<
  TName extends string = string,
  TSchema extends z.ZodType = z.ZodType,
> {
  readonly name: TName;
  readonly iosOnly?: true;
  readonly androidOnly?: true;
  readonly namespace: MethodNamespace;
  readonly category: MethodCategory;
  readonly traceType: MethodTraceType;
  readonly readOnlyTimeout: boolean;
  readonly argsSchema: TSchema;
  readonly iosArgsSchema?: z.ZodType;
}

/**
 * Single declarative source of truth for all `tea.*` RPC methods.
 * Names, namespaces, timeline categories, trace types, read-only timeout hints,
 * and Zod v4 schemas are all derived from this registry.
 */
export const TEA_METHOD_SPECS = [
  {
    name: "getCapabilities",
    namespace: "top",
    category: "excluded",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: NoArgsSchema,
  },
  {
    name: "listApps",
    namespace: "top",
    category: "excluded",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: z.tuple([ListAppsOptionsSchema.optional()]),
  },
  {
    name: "openApp",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: OpenAppArgsSchema,
    iosArgsSchema: AppIdOnlyArgsSchema,
  },
  {
    name: "closeApp",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: AppIdOnlyArgsSchema,
  },
  {
    name: "openUrl",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: OpenUrlArgsSchema,
  },
  {
    name: "isAccessibilityReady",
    iosOnly: true,
    namespace: "top",
    category: "call",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: IsAccessibilityReadyArgsSchema,
  },
  {
    name: "uiTree",
    namespace: "top",
    category: "call",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: z.tuple([UiTreeOptionsSchema.optional()]),
  },
  {
    name: "waitFor",
    namespace: "top",
    category: "call",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: z.tuple([WaitForStepSchema]),
  },
  {
    name: "waitForPage",
    androidOnly: true,
    namespace: "top",
    category: "call",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: z.tuple([WaitForStepSchema]),
  },
  {
    name: "screenshot",
    namespace: "top",
    category: "call",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: NoArgsSchema,
  },
  {
    name: "click",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: z.tuple([ClickRequestSchema]),
  },
  {
    name: "typeText",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: TypeTextArgsSchema,
    iosArgsSchema: IosTypeTextArgsSchema,
  },
  {
    name: "setClipboard",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: SetClipboardArgsSchema,
  },
  {
    name: "scroll",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: z.tuple([ScrollOptionsSchema]),
  },
  {
    name: "swipe",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: z.tuple([SwipeOptionsSchema]),
  },
  {
    name: "drag",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: z.tuple([DragTargetSchema, DragTargetSchema, DragOptionsSchema.optional()]),
  },
  {
    name: "pressKey",
    namespace: "top",
    category: "action",
    traceType: "action",
    readOnlyTimeout: false,
    argsSchema: PressKeyArgsSchema,
  },
  {
    name: "fastFindByImage",
    namespace: "top",
    category: "call",
    traceType: "vision",
    readOnlyTimeout: true,
    argsSchema: FastFindByImageArgsSchema,
  },
  {
    name: "waitTransient",
    namespace: "top",
    category: "call",
    traceType: "observe",
    readOnlyTimeout: true,
    argsSchema: z.tuple([WaitTransientOptionsSchema]),
  },
  {
    name: "sleep",
    namespace: "top",
    category: "excluded",
    traceType: "observe",
    readOnlyTimeout: false,
    argsSchema: SleepArgsSchema,
  },
  {
    name: "map.overview",
    namespace: "map",
    category: "excluded",
    traceType: "map",
    readOnlyTimeout: false,
    argsSchema: z.tuple([MapOverviewOptionsSchema.optional()]),
  },
  {
    name: "map.inspect",
    namespace: "map",
    category: "excluded",
    traceType: "map",
    readOnlyTimeout: false,
    argsSchema: z.tuple([MapInspectOptionsSchema]),
  },
  {
    name: "map.route",
    namespace: "map",
    category: "excluded",
    traceType: "map",
    readOnlyTimeout: false,
    argsSchema: z.tuple([MapRouteOptionsSchema]),
  },
] as const satisfies readonly TeaMethodSpec[];

export type TeaMethodSpecEntry = (typeof TEA_METHOD_SPECS)[number];
export type TeaMethodName = TeaMethodSpecEntry["name"];
export type TimelineCallOp = Extract<TeaMethodSpecEntry, { category: "call" }>["name"];
const TEA_METHOD_SPEC_MAP: ReadonlyMap<string, TeaMethodSpecEntry> = new Map(
  TEA_METHOD_SPECS.map((spec) => [spec.name, spec]),
);

export function getMethodSpec(method: string): TeaMethodSpecEntry | undefined {
  return TEA_METHOD_SPEC_MAP.get(method);
}

export function methodNamesForPlatform(platform?: TargetPlatform): TeaMethodName[] {
  return TEA_METHOD_SPECS.filter(
    (spec) =>
      (!("iosOnly" in spec) || isIosPlatform(platform)) &&
      (!("androidOnly" in spec) || platform === "android"),
  ).map((spec) => spec.name);
}

export const TEA_METHOD_NAMES: readonly TeaMethodName[] = methodNamesForPlatform();

export const TEA_ALL_METHOD_NAMES: readonly TeaMethodName[] = TEA_METHOD_SPECS.map(
  (spec) => spec.name,
);

export const TEA_WORKER_TOP_METHODS: readonly string[] = TEA_METHOD_SPECS.filter(
  (spec) => spec.namespace === "top",
).map((spec) => spec.name);

export const TEA_WORKER_MAP_METHODS: readonly string[] = TEA_METHOD_SPECS.filter(
  (spec) => spec.namespace === "map",
).map((spec) => spec.name.slice("map.".length));

export const READ_ONLY_TIMEOUT_OPS: ReadonlySet<string> = new Set(
  TEA_METHOD_SPECS.filter((spec) => spec.readOnlyTimeout).map((spec) => spec.name),
);

type RpcSchemaMap = {
  [S in TeaMethodSpecEntry as S["name"]]: S["argsSchema"];
};

function buildRpcSchemaMap(): RpcSchemaMap {
  const out = Object.create(null) as Record<string, z.ZodType>;
  for (const spec of TEA_METHOD_SPECS) {
    out[spec.name] = spec.argsSchema;
  }
  return out as RpcSchemaMap;
}

/**
 * Registry mapping every `tea.*` RPC method to its primary Zod v4 schema so
 * CI contract gates and dispatch can cross-verify complete protocol coverage.
 */
export const TEA_RPC_SCHEMAS: Readonly<RpcSchemaMap> = Object.freeze(buildRpcSchemaMap());

export type RpcArgs<K extends TeaMethodName> = z.output<RpcSchemaMap[K]>;
export type RpcCall = { [K in TeaMethodName]: { name: K; args: RpcArgs<K> } }[TeaMethodName];

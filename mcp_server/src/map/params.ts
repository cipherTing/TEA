import { z } from "zod/v4";
import { optionsObject } from "../protocol/schemas.js";

const RouteKindSchema = z.enum(["page", "layout", "branch", "modal", "external"]);
export type RouteKind = z.infer<typeof RouteKindSchema>;

const FeatureKindSchema = z.enum(["panel", "section", "overlay"]);
export type FeatureKind = z.infer<typeof FeatureKindSchema>;

const MapDirectionSchema = z.enum(["both", "in", "out"]);
export type MapDirection = z.infer<typeof MapDirectionSchema>;

const MapEdgeTypeSchema = z.enum([
  "parent",
  "nav",
  "lateral",
  "back",
  "feature",
  "domain",
  "embed",
  "index",
]);
export type MapEdgeType = z.infer<typeof MapEdgeTypeSchema>;

export const MapOverviewOptionsSchema = optionsObject({
  workspaceRoot: z.string().trim().min(1).optional(),
  project: z.string().trim().min(1).optional(),
  root: z.string().trim().min(1).optional(),
  maxDepth: z.number().int().min(1).max(8).optional(),
  includeAudit: z.boolean().optional(),
});
export type MapOverviewOptions = z.infer<typeof MapOverviewOptionsSchema>;

export const MapInspectOptionsSchema = z
  .object({
    workspaceRoot: z.string().trim().min(1).optional(),
    project: z.string().trim().min(1).optional(),
    node: z.string().trim().min(1).optional(),
    query: z.string().trim().min(1).optional(),
    route: RouteKindSchema.optional(),
    kind: FeatureKindSchema.optional(),
    depth: z.number().int().min(0).max(3).optional(),
    direction: MapDirectionSchema.optional(),
    edgeTypes: z.array(MapEdgeTypeSchema).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict()
  .refine((o) => o.node || o.query || o.route || o.kind, "Provide node, query, route or kind.")
  .refine(
    (o) => !o.node || !(o.query || o.route || o.kind),
    "node is mutually exclusive with query / route / kind.",
  )
  .refine((o) => !(o.route && o.kind), "route and kind are mutually exclusive.");
export type MapInspectOptions = z.infer<typeof MapInspectOptionsSchema>;

export const MapRouteOptionsSchema = z
  .object({
    workspaceRoot: z.string().trim().min(1).optional(),
    project: z.string().trim().min(1).optional(),
    from: z.string().trim().min(1),
    to: z.string().trim().min(1),
    maxHops: z.number().int().min(1).max(12).optional(),
    alternatives: z.number().int().min(1).max(3).optional(),
    exclude: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();
export type MapRouteOptions = z.infer<typeof MapRouteOptionsSchema>;

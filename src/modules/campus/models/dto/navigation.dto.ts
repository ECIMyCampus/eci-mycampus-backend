import { z } from 'zod';

export const NavigationQuerySchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  accessibleOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((val) => (typeof val === 'string' ? val === 'true' : val))
    .optional(),
});

export type NavigationQueryDTO = z.infer<typeof NavigationQuerySchema>;

export const RouteStepSchema = z.object({
  stepNumber: z.number(),
  nodeId: z.string(),
  nodeName: z.string(),
  instruction: z.string(),
  distanceMeters: z.number(),
});

export type RouteStepDTO = z.infer<typeof RouteStepSchema>;

export const RouteResponseSchema = z.object({
  from: z.string(),
  to: z.string(),
  totalDistanceMeters: z.number(),
  estimatedMinutes: z.number(),
  accessible: z.boolean(),
  path: z.array(z.string()),
  steps: z.array(RouteStepSchema),
});

export type RouteResponseDTO = z.infer<typeof RouteResponseSchema>;

export const CampusNodeSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  category: z.string(),
  hasElevator: z.boolean(),
  buildingId: z.string().nullable().optional(),
});

export type CampusNodeDTO = z.infer<typeof CampusNodeSchema>;

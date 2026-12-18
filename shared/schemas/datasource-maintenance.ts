import { z } from "zod"
import { datasourceInputSchema } from "./datasource.js"
import { workspaceSummarySchema } from "./workspace-summary.js"

const [sqlite, postgres, mysql] = datasourceInputSchema.options
const revision = z.int().nonnegative()
const impactRevision = z.string().regex(/^[a-f0-9]{64}$/)
const impact = z.strictObject({
    revision: impactRevision,
    workspaces: z.array(workspaceSummarySchema.pick({ id: true, title: true, revision: true, trashedAt: true })),
}).nullable()

export const connectionDetailsSchema = z.strictObject({
    revision,
    impact,
    connection: z.discriminatedUnion("engine", [
        sqlite,
        postgres.extend({ config: postgres.shape.config.omit({ password: true }) }),
        mysql.extend({ config: mysql.shape.config.omit({ password: true }) }),
    ]),
})

export const connectionChangeSchema = z.strictObject({
    revision,
    confirmTarget: z.boolean().optional(),
    impactRevision: impactRevision.optional(),
    connection: z.discriminatedUnion("engine", [
        sqlite,
        postgres.extend({ config: postgres.shape.config.partial({ password: true }) }),
        mysql.extend({ config: mysql.shape.config.partial({ password: true }) }),
    ]),
})

export const connectionCheckSchema = z.strictObject({
    revision,
    impact: impact.optional(),
    checkedAt: z.iso.datetime(),
    added: z.array(z.string()),
    changed: z.array(z.string()),
    removed: z.array(z.string()),
    complete: z.boolean(),
    canSave: z.boolean(),
})

export type ConnectionDetails = z.output<typeof connectionDetailsSchema>
export type ConnectionChange = z.output<typeof connectionChangeSchema>
export type ConnectionCheck = z.output<typeof connectionCheckSchema>

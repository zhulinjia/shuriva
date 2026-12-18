import { z } from "zod"

const connectionFields = {
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65535),
    database: z.string().min(1).max(255),
    user: z.string().min(1).max(255),
    password: z.string().max(4096),
}

const sqlitePathSchema = z.strictObject({ path: z.string().min(1).max(4096) })

export const datasourceInputSchema = z.discriminatedUnion("engine", [
    z
        .object({
            name: z.string().trim().min(1).max(120),
            engine: z.literal("sqlite"),
            config: sqlitePathSchema,
        })
        .strict(),
    z
        .object({
            name: z.string().trim().min(1).max(120),
            engine: z.literal("postgresql"),
            config: z
                .object({
                    ...connectionFields,
                    schema: z.string().min(1).max(255).default("public"),
                    ssl: z.boolean().default(false),
                })
                .strict(),
        })
        .strict(),
    z
        .object({
            name: z.string().trim().min(1).max(120),
            engine: z.literal("mysql"),
            config: z.object({ ...connectionFields, ssl: z.boolean().default(false) }).strict(),
        })
        .strict(),
])

export type CreateDatasourceInput = z.input<typeof datasourceInputSchema>
export type DatasourceInput = z.output<typeof datasourceInputSchema>
export const apiEngineSchema = z.enum(["rest", "graphql"])
export type ApiEngine = z.infer<typeof apiEngineSchema>
export function isApiEngine(engine: string): engine is ApiEngine {
    return engine === "rest" || engine === "graphql"
}
export type DatasourceEngine = DatasourceInput["engine"] | "file" | ApiEngine
export const publicDatasourceSchema = z.object({ id: z.string().min(1), name: z.string(), engine: z.enum(["file", "sqlite", "mysql", "postgresql", ...apiEngineSchema.options]) })
export const listedDatasourceSchema = publicDatasourceSchema.extend({ createdAt: z.string() })
export const datasourceDeletionSchema = z.strictObject({ ok: z.literal(true) })
export const datasourceListSchema = z.array(listedDatasourceSchema)
export type PublicDatasource = z.infer<typeof publicDatasourceSchema>
export type ListedDatasource = z.infer<typeof listedDatasourceSchema>

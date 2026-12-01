import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { querySchema, workspaceDocumentSchema, workspaceRuntimeParamsSchema } from "../../src/shared/workspace-schema.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { idParamsSchema, parseInput } from "../http.js"
import { executeWorkspaceComponent, validateWorkspaceForSave } from "./runtime.js"
import type { WorkspaceStore } from "./store.js"

const queryParamsSchema = idParamsSchema.extend({ queryId: z.string().min(1).max(255) })
const updateSchema = z.object({
  revision: z.number().int().positive(),
  document: workspaceDocumentSchema,
}).strict()
const revisionSchema = z.number().int().positive()
const componentRequest = {
    componentId: z.string().min(1).max(255),
    params: workspaceRuntimeParamsSchema.optional(),
}
const componentPreviewSchema = z.object({ ...componentRequest, document: workspaceDocumentSchema }).strict()
const componentQuerySchema = z.object({ ...componentRequest, revision: revisionSchema }).strict()
const previewSchema = z.union([querySchema, componentPreviewSchema])

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  workspaces: WorkspaceStore,
  sources: DatasourceService,
): void {
  app.get("/api/workspaces", async () => workspaces.list())

  app.get("/api/workspaces/:id", async (request) => {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const workspace = workspaces.get(id)
    if (!workspace) throw new ServiceError("not_found", "Workspace not found")
    return workspace
  })

  app.post("/api/workspaces", async (request, reply) => {
    const parsed = workspaceDocumentSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid workspace description",
        issues: parsed.error.issues.map((issue) => issue.message),
      })
    }
    await validateWorkspaceForSave(sources, parsed.data)
    return reply.code(201).send(workspaces.create(parsed.data))
  })

  app.post("/api/workspaces/preview", async (request) => {
    const input = parseInput(previewSchema, request.body, "Invalid query")
    const rows = "document" in input
        ? await executeWorkspaceComponent(sources, input.document, input.componentId, input.params)
        : await sources.execute(input)
    return { rows }
  })

  app.put("/api/workspaces/:id", async (request) => {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace description")
    const input = parseInput(updateSchema, request.body, "Invalid workspace description")
    await validateWorkspaceForSave(sources, input.document)
    return workspaces.update(id, input.revision, input.document)
  })

  app.delete("/api/workspaces/:id", async (request) => {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    workspaces.remove(id)
    return { ok: true }
  })

  app.get("/api/workspaces/:id/queries/:queryId", async (request) => {
    const { id, queryId } = parseInput(queryParamsSchema, request.params, "Invalid query")
    const workspace = workspaces.get(id)
    if (!workspace) throw new ServiceError("not_found", "Workspace not found")
    if (workspace.document.version !== 1) {
      throw new ServiceError("invalid_input", "当前工作台需要按组件运行查询。", "workspace_component_required")
    }
    const query = workspace.document.queries.find((item) => item.id === queryId)
    if (!query) throw new ServiceError("not_found", "Query not found")
    return { rows: await sources.execute(query) }
  })

  app.post("/api/workspaces/:id/query", async (request) => {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const input = parseInput(componentQuerySchema, request.body, "无效的工作台运行参数。")
    const workspace = workspaces.get(id)
    if (!workspace) throw new ServiceError("not_found", "Workspace not found")
    const conflict = () => new ServiceError("conflict", "工作台版本已更新，请重新打开工作台后查询。", "workspace_revision_conflict")
    if (workspace.revision !== input.revision) throw conflict()
    const rows = await executeWorkspaceComponent(sources, workspace.document, input.componentId, input.params)
    if (workspaces.get(id)?.revision !== input.revision) throw conflict()
    return { rows }
  })
}

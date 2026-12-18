import type { FastifyInstance } from "fastify"
import type { EventKind } from "../../shared/schemas/instance-activity.js"
import type { Application } from "../application.js"

// Match only registered templates. Unknown paths, query strings, identifiers and bodies never enter the log.
function eventFor(method: string, route: string, status: number): EventKind | undefined {
    if (route === "/api/auth/login") return "login"
    if (status === 401 || status === 403) return "access"
    if (method === "GET" || method === "HEAD") return status >= 500 ? "failure" : undefined
    return changedResource(route, method) ?? (status >= 400 ? "failure" : undefined)
}

function changedResource(route: string, method: string): EventKind | undefined {
    if (route === "/api/auth/logout") return "logout"
    if (route === "/api/auth/revoke-others") return "revoke"
    if (route.startsWith("/api/settings/")) return "configuration"
    if (route.startsWith("/api/assistant/")) return "assistant"
    if (route.endsWith("/descriptions")) return "descriptions"
    if (route.endsWith("/metadata")) return "metadata"
    if (route.endsWith("/file-import")) return "import"
    if (route.startsWith("/api/datasources")) return "datasource"
    if (route.endsWith("/export") || route.includes("/export/") || route === "/api/action-downloads") return "export"
    if (route === "/api/database/authorize") return "grant"
    if (/\/(execute|confirm)$/.test(route)) return "execute"
    if (/\/(reconcile|resolve)$/.test(route)) return "reconcile"
    if (route.startsWith("/api/database/") || route.includes("/actions/")) return "action"
    if (route.includes("/transforms/") && !route.endsWith("/run")) return "script"
    if (method === "PUT" || method === "DELETE" || /\/(workspaces|manage|duplicate)$/.test(route)) return "workspace"
}

export function recordActivity(api: FastifyInstance, { activity }: Application) {
    api.addHook("onResponse", async (request, reply) => {
        const kind = eventFor(request.method, request.routeOptions.url ?? "", reply.statusCode)
        if (kind && !activity.record(kind, reply.statusCode)) request.log.error("Instance activity unavailable")
    })
}

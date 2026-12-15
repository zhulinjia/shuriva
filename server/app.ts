import Fastify, { LogController } from "fastify"
import cookie from "@fastify/cookie"
import fastifyStatic from "@fastify/static"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { WorkflowPilot } from "./actions/workflow-policy.js"
import { createApplication, type PilotOptions } from "./application.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "./request-limits.js"
import { registerErrorHandler } from "./http/error-handler.js"
import { API_PREFIX, registerApiRoutes } from "./routes/index.js"
import { transformWorkerPolicy } from "../shared/transform-csp.js"
import type { Storage } from "./storage.js"

type AppOptions = {
  notes?: PilotOptions
  workflows?: WorkflowPilot
  serveStatic?: boolean
  enableLogging?: boolean
}

/** Compose the application; storage is owned and closed by the caller. */
export async function createApp(storage: Storage, options: AppOptions = {}) {
  const app = Fastify({
    logger: options.enableLogging ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: DEFAULT_REQUEST_BODY_BYTES,
    requestTimeout: 30_000,
  })
  registerErrorHandler(app)
  await app.register(cookie)

  const application = createApplication(storage, options.notes, options.workflows)
  application.recover()
  app.addHook("onClose", application.close)
  registerApiRoutes(app, application, {
    allowedOrigin: process.env.SHURIVA_ORIGIN,
    secureCookie: process.env.SHURIVA_SECURE_COOKIE === "true",
  })

  if (options.serveStatic) {
    const assets = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../dist/" : "../../dist/", import.meta.url))
    if (!existsSync(resolve(assets, "index.html"))) throw new Error("Frontend assets are missing. Run pnpm build:app before starting the service.")
    await app.register(fastifyStatic, {
      root: assets, wildcard: false,
      setHeaders(response, path) {
        if (/[\\/]sandbox-worker-[^\\/]+\.js$/.test(path)) response.setHeader("Content-Security-Policy", transformWorkerPolicy)
      },
    })
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith(API_PREFIX + "/")) return reply.code(404).send({ error: "Not found" })
      return reply.sendFile("index.html")
    })
  }
  return app
}

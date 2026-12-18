import Fastify, { LogController } from "fastify"
import cookie from "@fastify/cookie"
import fastifyStatic from "@fastify/static"
import { accessSync, constants, statSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { WorkflowPilot } from "./actions/workflow-policy.js"
import { createApplication, type PilotOptions } from "./application.js"
import { readServerAccess } from "./config/access.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "./request-limits.js"
import { registerErrorHandler } from "./http/error-handler.js"
import { API_PREFIX, registerApiRoutes, registerHealthRoutes } from "./routes/index.js"
import { transformWorkerPolicy } from "../shared/transform-csp.js"
import type { Storage } from "./storage.js"

type AppOptions = {
  notes?: PilotOptions
  workflows?: WorkflowPilot
  serveStatic?: boolean
  enableLogging?: boolean
}

export class FrontendAssetsError extends Error {
  constructor() {
    super("Frontend assets are missing or unreadable. Run pnpm build:app before starting the service.")
  }
}

export function frontendAssets(root = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../dist/" : "../../dist/", import.meta.url))) {
  const entry = resolve(root, "index.html")
  try {
    const stat = statSync(entry)
    if (stat.isFile() && stat.size > 0) {
      accessSync(entry, constants.R_OK)
      return root
    }
  } catch {
    // Keep local filesystem paths out of operator diagnostics.
  }
  throw new FrontendAssetsError()
}

/** Compose the application; storage is owned and closed by the caller. */
export async function createApp(storage: Storage, options: AppOptions = {}) {
  const access = readServerAccess(storage, process.env)
  const assets = options.serveStatic ? frontendAssets() : undefined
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
  application.logs.start()
  registerApiRoutes(app, application, access)
  registerHealthRoutes(app, application.isReady)

  if (assets) {
    await app.register(fastifyStatic, {
      root: assets, wildcard: false,
      setHeaders(response, path) {
        if (/[\\/]sandbox-worker-[^\\/]+\.js$/.test(path)) response.setHeader("Content-Security-Policy", transformWorkerPolicy)
      },
    })
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith(API_PREFIX + "/") || request.url.startsWith("/health/")) return reply.code(404).send({ error: "Not found" })
      return reply.sendFile("index.html")
    })
  }
  return app
}

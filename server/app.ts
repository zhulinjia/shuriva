import Fastify, { LogController } from "fastify"
import cookie from "@fastify/cookie"
import fastifyStatic from "@fastify/static"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createApplication } from "./application.js"
import { registerErrorHandler } from "./http/error-handler.js"
import { API_PREFIX, registerApiRoutes } from "./routes/index.js"
import type { Storage } from "./storage.js"

type AppOptions = {
  serveStatic?: boolean
  enableLogging?: boolean
}

/** Compose the application; storage is owned and closed by the caller. */
export async function createApp(storage: Storage, options: AppOptions = {}) {
  const app = Fastify({
    logger: options.enableLogging ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
  })
  registerErrorHandler(app)
  await app.register(cookie)

  const application = createApplication(storage)
  app.addHook("onClose", async () => { await application.sources.close() })
  registerApiRoutes(app, application, {
    allowedOrigin: process.env.SHURIVA_ORIGIN,
    secureCookie: process.env.SHURIVA_SECURE_COOKIE === "true",
  })

  if (options.serveStatic) {
    const assets = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../dist/" : "../../dist/", import.meta.url))
    if (!existsSync(resolve(assets, "index.html"))) throw new Error("Frontend assets are missing. Run pnpm build:app before starting the service.")
    await app.register(fastifyStatic, { root: assets, wildcard: false })
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith(API_PREFIX + "/")) return reply.code(404).send({ error: "Not found" })
      return reply.sendFile("index.html")
    })
  }
  return app
}

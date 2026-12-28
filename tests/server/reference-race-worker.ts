import { parentPort, workerData } from "node:worker_threads"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createApplication } from "../../server/application.js"
import { ServiceError } from "../../server/errors.js"
import { createStorage } from "../../server/storage.js"

type RaceJob = {
  directory: string
  sourceId: string
  operation: "create" | "remove"
  document: unknown
  signal: SharedArrayBuffer
}

const job = workerData as RaceJob
const storage = createStorage(job.directory)
const { workspaces, sources } = createApplication(storage)
const signal = new Int32Array(job.signal)
parentPort?.postMessage({ ready: true })
while (Atomics.load(signal, 0) === 0) Atomics.wait(signal, 0, 0)

try {
  if (job.operation === "create") {
    await workspaces.create(workspaceDocumentSchema.parse(job.document))
  } else {
    await sources.remove(job.sourceId)
  }
  parentPort?.postMessage({ outcome: "ok" })
} catch (error) {
  // Distinguish a lost source during schema validation from unrelated conflicts.
  const outcome = error instanceof ServiceError
    ? error.reason ? error.code + ":" + error.reason : error.code
    : "unexpected"
  parentPort?.postMessage({ outcome })
} finally {
  storage.close()
}

import { rm } from "node:fs/promises"

// TypeScript leaves emitted modules behind when their source files move.
await rm(new URL("../dist-server", import.meta.url), { recursive: true, force: true })

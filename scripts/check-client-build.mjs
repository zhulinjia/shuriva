import assert from "node:assert/strict"
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const directory = fileURLToPath(new URL("../dist/assets/", import.meta.url))
const limit = 500_000
const scripts = readdirSync(directory)
    .filter((name) => name.endsWith(".js"))
    .map((name) => ({ name, bytes: statSync(join(directory, name)).size }))
    .sort((left, right) => right.bytes - left.bytes)

assert.ok(scripts.length > 0, "Missing client build")
const largest = scripts[0]
console.log(`Largest minified JS chunk: ${largest.name} (${largest.bytes} bytes)`)
assert.ok(largest.bytes <= limit, `Client chunk exceeds ${limit} bytes. Check eager imports and the affected browser route.`)

import { AdminAccountChange } from "./auth/admin-account.js"
import { createInterface } from "node:readline/promises"
import { stdin, stdout } from "node:process"
import { AuthStore } from "./auth/store.js"
import { createStorage } from "./storage.js"

async function secret(prompt: string): Promise<string> {
  if (!stdin.isTTY) throw new Error("Run this command from an interactive terminal")
  stdout.write(prompt)
  stdin.setRawMode(true)
  stdin.resume()
  let value = ""
  try {
    return await new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        stdin.off("data", receive)
        stdin.off("end", onEnd)
        stdin.off("error", onError)
      }
      const receive = (chunk: Buffer) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\u0003") {
            cleanup()
            reject(new Error("Cancelled"))
            return
          }
          if (char === "\r" || char === "\n") {
            cleanup()
            resolve(value)
            return
          }
          if (char === "\u007f" || char === "\b") value = value.slice(0, -1)
          else if (char >= " ") value += char
          if (value.length > 1024) {
            cleanup()
            reject(new Error("Password is too long"))
            return
          }
        }
      }
      const onEnd = () => { cleanup(); reject(new Error("Input closed")) }
      const onError = () => { cleanup(); reject(new Error("Input failed")) }
      stdin.on("data", receive)
      stdin.once("end", onEnd)
      stdin.once("error", onError)
    })
  } finally {
    stdin.setRawMode(false)
    stdin.pause()
    stdout.write("\n")
  }
}

async function main() {
  if (!stdin.isTTY) throw new Error("Administrator setup requires an interactive terminal")
  const storage = createStorage()
  try {
    const change = new AdminAccountChange(new AuthStore(storage.db), process.argv[2] === "reset-password")
    let username = change.username
    if (!username) {
      const input = createInterface({ input: stdin, output: stdout })
      const closed = new AbortController()
      input.once("close", () => closed.abort())
      try {
        username = (await input.question("Administrator username: ", { signal: closed.signal })).trim()
      } finally {
        input.close()
      }
    }
    const password = await secret("Password (at least 12 characters): ")
    const confirmation = await secret("Confirm password: ")
    if (password !== confirmation) throw new Error("Passwords do not match")
    await change.save(username, password)
    stdout.write("Administrator credentials saved. Existing sessions were revoked.\n")
  } finally {
    storage.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Administrator setup failed")
  process.exitCode = 1
})

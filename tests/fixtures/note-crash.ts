import { createApp } from "../../server/app.js"
import type { NoteGrant } from "../../server/actions/note-policy.js"
import { PostgresNoteDriver } from "../../server/datasources/note-postgres.js"
import { createStorage } from "../../server/storage.js"
import { WRITE_HEADERS } from "../server/fixture.js"

// An abrupt process exit after the external COMMIT deliberately bypasses the local ledger finish.
class CrashAfterCommit extends PostgresNoteDriver {
    override async commit(...args: Parameters<PostgresNoteDriver["commit"]>) {
        const result = await super.commit(...args)
        if (result === "succeeded") process.exit(73)
        return result
    }
}

type Request = { directory: string; grant: NoteGrant; cookie: string; url: string; payload: object }
process.once("message", async ({ directory, grant, cookie, url, payload }: Request) => {
    const storage = createStorage(directory)
    const app = await createApp(storage, {
        notes: { pilot: { grants: () => [grant], reviewer: "local-operator" }, driver: new CrashAfterCommit() },
    })
    await app.inject({ method: "POST", url, headers: { ...WRITE_HEADERS, cookie }, payload })
    await app.close()
    storage.close()
    process.exit(1)
})

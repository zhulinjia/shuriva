import { useState } from "react"
import { createClientId } from "@/lib/client-id"
import { ApiError } from "@/services/api/http"

// An uncertain response keeps this form's operation alive until a confirmed save or a different submission.
class CreateOperation {
    #attempt: { body: string; key: string } | null = null

    key(input: unknown) {
        const body = JSON.stringify(input)
        if (this.#attempt === null || this.#attempt.body !== body) this.#attempt = { body, key: createClientId() }
        return this.#attempt.key
    }

    complete() {
        this.#attempt = null
    }

    failed(error: unknown) {
        // Only a confirmed deletion allows another explicit submit to create a new resource.
        if (error instanceof ApiError && error.status === 409 && error.code === "creation_removed") this.complete()
    }
}

export function useCreateOperation() {
    const [operation] = useState(() => new CreateOperation())
    return operation
}

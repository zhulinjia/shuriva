import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { datasourceListQuery } from "../queries"
import { createDatabaseSource } from "@/services/api/datasources"
import { useCreateOperation } from "../use-create-operation"

const initialNetworkFields = {
    host: "127.0.0.1",
    port: "5432",
    database: "",
    user: "",
    password: "",
    schema: "public",
    ssl: false,
}
export type NetworkFields = typeof initialNetworkFields
const networkKeys = Object.keys(initialNetworkFields) as (keyof NetworkFields)[]
const networkEngines = ["postgresql", "mysql"] as const
const initialConnections = {
    postgresql: initialNetworkFields,
    mysql: { ...initialNetworkFields, port: "3306" },
}

export function useDatabaseConnection() {
    const client = useQueryClient()
    const [engine, setEngine] = useState<"sqlite" | "postgresql" | "mysql">("sqlite")
    const [name, setName] = useState("")
    const [path, setPath] = useState("")
    const [connections, setConnections] = useState(initialConnections)
    const [defaults, setDefaults] = useState(initialConnections)
    const network = engine === "sqlite" ? initialNetworkFields : connections[engine]
    function updateNetwork(change: Partial<NetworkFields>) {
        if (engine === "sqlite") return
        setConnections((previous) => ({ ...previous, [engine]: { ...previous[engine], ...change } }))
    }
    const creation = useCreateOperation()
    const edited =
        !!name.trim() ||
        !!path.trim() ||
        networkEngines.some((type) => networkKeys.some((key) => connections[type][key] !== defaults[type][key]))
    const add = useMutation({
        mutationFn: () => {
            const { host, port, database, user, password, schema, ssl } = network
            const input = {
                name,
                ...(engine === "sqlite"
                    ? ({ engine, config: { path } } as const)
                    : {
                          engine,
                          config: { host, port: Number(port), database, user, password, ssl, ...(engine === "postgresql" && { schema }) },
                      }),
            }
            return createDatabaseSource(input, creation.key(input))
        },
        onError: (error) => creation.failed(error),
        onSuccess: () => {
            creation.complete()
            // Mark stale even if the form unmounts. The active page or picker owns the next read.
            void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey, refetchType: "none" })
            setName("")
            if (engine === "sqlite") {
                setPath("")
                return
            }
            const next = { ...network, password: "" }
            setConnections((previous) => ({ ...previous, [engine]: next }))
            setDefaults((previous) => ({ ...previous, [engine]: next }))
        },
    })

    function changeEngine(next: typeof engine) {
        if (next === engine) return
        setEngine(next)
        add.reset()
    }
    return { engine, changeEngine, name, setName, path, setPath, network, updateNetwork, edited, add }
}

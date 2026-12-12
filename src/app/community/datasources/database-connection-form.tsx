import { useReportDirty } from "../use-report-dirty"
import { useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { createDatabaseSource } from "@/services/api/datasources"
import { apiErrorMessage } from "@/services/api/http"
import { useCreateOperation } from "../use-create-operation"

export function DatabaseConnectionForm({ onDirtyChange, onCreated }: { onDirtyChange: (dirty: boolean) => void; onCreated: () => void }) {
    const [engine, setEngine] = useState<"sqlite" | "postgresql" | "mysql">("sqlite")
    const [name, setName] = useState("")
    const [path, setPath] = useState("")
    const [host, setHost] = useState("127.0.0.1")
    const [port, setPort] = useState("5432")
    const [database, setDatabase] = useState("")
    const [user, setUser] = useState("")
    const [password, setPassword] = useState("")
    const [schema, setSchema] = useState("public")
    const [ssl, setSsl] = useState(false)
    const creation = useCreateOperation()
    const [edited, setEdited] = useState(false)
    const add = useMutation({
        mutationFn: () => {
            const input = {
                name,
                ...(engine === "sqlite"
                    ? { engine, config: { path } } as const
                    : { engine, config: { host, port: Number(port), database, user, password, ssl, ...(engine === "postgresql" && { schema }) } }),
            }
            return createDatabaseSource(input, creation.key(input))
        },
        onSuccess: () => {
            creation.complete()
            setName("")
            setPath("")
            setPassword("")
            setEdited(false)
            onCreated()
        },
    })
    useReportDirty(edited || add.isPending, onDirtyChange)
    return (
        <form
            className="rounded-lg border bg-card p-5"
            onChange={() => setEdited(true)}
            onSubmit={(event) => {
                event.preventDefault()
                add.mutate()
            }}
        >
            <fieldset disabled={add.isPending} className="grid content-start gap-3">
                <h2 className="font-medium">连接数据库</h2>
                <label className="grid gap-1.5 text-sm">
                    名称
                    <Input value={name} onChange={(event) => setName(event.target.value)} required />
                </label>
                <label className="grid gap-1.5 text-sm">
                    类型
                    <select
                        className="h-9 rounded-md border bg-background px-2"
                        value={engine}
                        onChange={(event) => {
                            const next = event.target.value as typeof engine
                            setEngine(next)
                            setPort(next === "mysql" ? "3306" : "5432")
                        }}
                    >
                        <option value="sqlite">SQLite</option>
                        <option value="postgresql">PostgreSQL</option>
                        <option value="mysql">MySQL</option>
                    </select>
                </label>
                {engine === "sqlite" ? (
                    <label className="grid gap-1.5 text-sm">
                        服务器上的数据库文件路径
                        <Input value={path} onChange={(event) => setPath(event.target.value)} required />
                        <span className="text-xs text-muted-foreground">填写运行 Shuriva 的服务器可访问的路径。</span>
                    </label>
                ) : (
                    <>
                        <div className="grid grid-cols-[1fr_100px] gap-2">
                            <label className="grid gap-1.5 text-sm">
                                主机
                                <Input value={host} onChange={(event) => setHost(event.target.value)} required />
                            </label>
                            <label className="grid gap-1.5 text-sm">
                                端口
                                <Input
                                    type="number"
                                    min="1"
                                    max="65535"
                                    value={port}
                                    onChange={(event) => setPort(event.target.value)}
                                    required
                                />
                            </label>
                        </div>
                        <label className="grid gap-1.5 text-sm">
                            数据库
                            <Input value={database} onChange={(event) => setDatabase(event.target.value)} required />
                        </label>
                        {engine === "postgresql" && (
                            <label className="grid gap-1.5 text-sm">
                                Schema
                                <Input value={schema} onChange={(event) => setSchema(event.target.value)} required />
                            </label>
                        )}
                        <label className="grid gap-1.5 text-sm">
                            用户名
                            <Input autoComplete="off" value={user} onChange={(event) => setUser(event.target.value)} required />
                        </label>
                        <label className="grid gap-1.5 text-sm">
                            密码
                            <Input
                                type="password"
                                autoComplete="new-password"
                                value={password}
                                onChange={(event) => setPassword(event.target.value)}
                            />
                        </label>
                        <Label className="flex items-center gap-2">
                            <input type="checkbox" checked={ssl} onChange={(event) => setSsl(event.target.checked)} />
                            使用 TLS 并校验证书
                        </Label>
                    </>
                )}
                {add.isError && (
                    <p role="alert" className="text-sm text-destructive">
                        {apiErrorMessage(add.error, "连接失败，请检查配置和数据库的只读权限。")}
                    </p>
                )}
                {add.isSuccess && (
                    <p role="status" className="text-sm text-green-700">
                        连接已添加。
                    </p>
                )}
                <Button type="submit" disabled={add.isPending}>
                    {add.isPending ? "正在连接…" : "测试并添加"}
                </Button>
            </fieldset>
        </form>
    )
}

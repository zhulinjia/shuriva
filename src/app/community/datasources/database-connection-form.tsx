import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { NetworkFields, useDatabaseConnection } from "./use-database-connection"

export function NetworkConnectionFields({
    engine,
    fields,
    onChange,
    passwordMode = "new",
}: {
    engine: "postgresql" | "mysql"
    fields: NetworkFields
    onChange: (change: Partial<NetworkFields>) => void
    passwordMode?: "new" | "keep" | "required" | "empty"
}) {
    const { host, port, database, user, password, schema, ssl } = fields
    return (
        <>
            <div className="col-span-full grid grid-cols-[minmax(0,1fr)_5.5rem] gap-3 @sm:grid-cols-[minmax(0,1fr)_7rem]">
                <label className="grid gap-1.5 text-sm">
                    主机
                    <Input
                        placeholder="如 db.example.com"
                        value={host}
                        onChange={(event) => onChange({ host: event.target.value })}
                        required
                    />
                </label>
                <label className="grid gap-1.5 text-sm">
                    端口
                    <Input
                        type="number"
                        min="1"
                        max="65535"
                        placeholder={engine === "mysql" ? "3306" : "5432"}
                        value={port}
                        onChange={(event) => onChange({ port: event.target.value })}
                        required
                    />
                </label>
            </div>
            <label className={engine === "mysql" ? "col-span-full grid gap-1.5 text-sm" : "grid gap-1.5 text-sm"}>
                数据库
                <Input placeholder="如 orders" value={database} onChange={(event) => onChange({ database: event.target.value })} required />
            </label>
            {engine === "postgresql" && (
                <label className="grid gap-1.5 text-sm">
                    Schema
                    <Input placeholder="如 public" value={schema} onChange={(event) => onChange({ schema: event.target.value })} required />
                </label>
            )}
            <label className="grid gap-1.5 text-sm">
                用户名
                <Input
                    autoComplete="off"
                    placeholder="如 readonly"
                    value={user}
                    onChange={(event) => onChange({ user: event.target.value })}
                    required
                />
            </label>
            <label className="grid gap-1.5 text-sm">
                密码
                <Input
                    type="password"
                    autoComplete="new-password"
                    placeholder={passwordMode === "keep" ? "留空保留原密码" : passwordMode === "required" ? "请重新输入密码" : "无密码可留空"}
                    disabled={passwordMode === "empty"}
                    required={passwordMode === "required"}
                    value={password}
                    onChange={(event) => onChange({ password: event.target.value })}
                />
            </label>
            <Label className="col-span-full flex items-center gap-2">
                <input type="checkbox" checked={ssl} onChange={(event) => onChange({ ssl: event.target.checked })} />
                使用 TLS 并校验证书
            </Label>
        </>
    )
}

export function SqlitePath({ path, setPath }: { path: string; setPath: (value: string) => void }) {
    return (
        <label className="col-span-full grid gap-1.5 text-sm">
            服务器上的数据库文件路径
            <Input placeholder="如 /data/orders.sqlite" value={path} onChange={(event) => setPath(event.target.value)} required />
            <span className="text-xs text-muted-foreground">填写运行 Shuriva 的服务器可访问的路径。</span>
        </label>
    )
}

export function DatabaseConnectionFields({ connection }: { connection: ReturnType<typeof useDatabaseConnection> }) {
    const { engine, path, setPath, network, updateNetwork } = connection
    return engine === "sqlite" ? <SqlitePath path={path} setPath={setPath} /> :
        <NetworkConnectionFields engine={engine} fields={network} onChange={updateNetwork} />
}

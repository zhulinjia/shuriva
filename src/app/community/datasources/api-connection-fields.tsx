import type { ApiAuth, ApiSource } from "@shared/schemas/api-source"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"

type Connection = Pick<ApiSource, "name" | "engine" | "endpoint" | "auth">

function canReuseCredential(current: Connection, saved?: Connection) {
    if (!saved || saved.auth.kind === "none") return false
    return current.engine === saved.engine && current.endpoint === saved.endpoint &&
        current.auth.kind === saved.auth.kind && current.auth.user === saved.auth.user &&
        current.auth.header === saved.auth.header
}

type Props = {
    source: Connection
    saved?: Connection
    onChange: (update: Partial<Connection>) => void
    includeName?: boolean
}

const methods = { none: "无认证", bearer: "Bearer Token", basic: "Basic", header: "API Key（自定义请求头）" }
const secrets = { bearer: "Token", basic: "密码", header: "API Key" }

export function ApiConnectionFields({ source, saved, onChange, includeName = true }: Props) {
    const { auth, endpoint, engine } = source
    const { secret, ...identity } = auth
    const reuse = canReuseCredential(source, saved)
    const graphql = engine === "graphql"
    function changeMethod(value: string) {
        const kind = (Object.keys(methods) as ApiAuth["kind"][]).find(key => key === value)
        if (kind) onChange({ auth: kind === "header" ? { kind, header: "X-API-Key" } : { kind } })
    }
    return <>
        {includeName && <label className="col-span-full grid min-w-0 gap-1.5 text-sm">
            数据源名称
            <Input placeholder="如 会员服务" value={source.name} maxLength={120}
                onChange={event => onChange({ name: event.target.value })} required />
        </label>}
        <label className="col-span-full grid min-w-0 gap-1.5 text-sm">
            {graphql ? "GraphQL 地址" : "服务地址"}
            <Input type="url" autoComplete="off" value={endpoint} maxLength={2048} required
                placeholder={graphql ? "https://example.com/graphql" : "https://example.com/api/v1"}
                onChange={event => onChange({ endpoint: event.target.value, auth: identity })} />
            <span className="text-xs text-muted-foreground">
                {graphql ? "填写完整的查询地址。" : "可包含公共路径前缀。"}请在认证区单独填写凭证。
            </span>
        </label>
        <label className="col-span-full grid min-w-0 gap-1.5 text-sm">
            认证方式
            <NativeSelect className="w-full" value={auth.kind} onChange={event => changeMethod(event.target.value)}>
                {Object.entries(methods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </NativeSelect>
        </label>
        {auth.kind === "basic" && <label className="grid min-w-0 gap-1.5 text-sm">
            用户名
            <Input value={auth.user ?? ""} placeholder="登录用户名" maxLength={255} required autoComplete="off"
                onChange={event => onChange({ auth: { ...identity, user: event.target.value } })} />
        </label>}
        {auth.kind === "header" && <label className="grid min-w-0 gap-1.5 text-sm">
            请求头名称
            <Input value={auth.header ?? ""} placeholder="如 X-API-Key" maxLength={100} required autoComplete="off"
                onChange={event => onChange({ auth: { ...identity, header: event.target.value } })} />
        </label>}
        {auth.kind !== "none" && <>
            <label className={`grid min-w-0 gap-1.5 text-sm ${auth.kind === "bearer" ? "col-span-full" : ""}`}>
                {secrets[auth.kind]}
                <Input type="password" autoComplete="new-password" value={secret ?? ""} required={!reuse} maxLength={8192}
                    placeholder={reuse ? "已配置，留空保持不变" : auth.kind === "bearer" ? "仅填写 Token" : "请输入" + secrets[auth.kind]}
                    onChange={event => onChange({ auth: event.target.value ? { ...identity, secret: event.target.value } : identity })} />
            </label>
            {saved && !reuse && !secret && <p role="status" className="col-span-full text-xs text-muted-foreground">
                服务地址或认证信息已更改，请重新填写凭证。
            </p>}
        </>}
    </>
}

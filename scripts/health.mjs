// Exercise both the built SPA and the protected API, without credentials or a business connection.
try {
    const port = Number(process.env.SHURIVA_PORT ?? 3000)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error()
    const check = async path => {
        const response = await fetch("http://127.0.0.1:" + port + path, {
            redirect: "error", signal: AbortSignal.timeout(4000),
        })
        await response.body?.cancel()
        return response
    }
    const [app, api] = await Promise.all([check("/"), check("/api/auth/session")])
    if (app.status !== 200 || !app.headers.get("content-type")?.includes("text/html") ||
        api.status !== 401 || !api.headers.get("content-type")?.includes("application/json")) throw new Error()
    console.log("Shuriva 服务可用")
} catch {
    console.error("Shuriva 健康检查失败，请核对端口、前端产物与后端服务。")
    process.exitCode = 1
}

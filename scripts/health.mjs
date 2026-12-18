// Probe local readiness without creating a stream of unauthenticated audit events.
try {
    const port = Number(process.env.SHURIVA_PORT ?? 3000)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error()
    const check = async path => {
        const response = await fetch("http://127.0.0.1:" + port + path, {
            redirect: "error", signal: AbortSignal.timeout(4000),
        })
        if (response.status !== 200) throw new Error()
        const type = response.headers.get("content-type")
        if (path === "/") {
            await response.body?.cancel()
            if (!type?.includes("text/html")) throw new Error()
        } else if (!type?.includes("application/json") || (await response.json()).status !== "ok") throw new Error()
    }
    await Promise.all([check("/"), check("/health/live"), check("/health/ready")])
    console.log("Shuriva 服务可用")
} catch {
    console.error("Shuriva 健康检查失败，请核对端口、前端产物与后端服务。")
    process.exitCode = 1
}

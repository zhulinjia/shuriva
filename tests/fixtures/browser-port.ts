import { randomInt } from "node:crypto"

// Port 0 can yield a browser-blocked port (e.g. 5061). Bind directly so a
// concurrent fixture cannot claim a port between probing and listening.
export async function listenForBrowser<T>(listen: (address: { host: string; port: number }) => Promise<T>) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await listen({ host: "127.0.0.1", port: randomInt(49152, 65536) })
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (attempt >= 8 || (code !== "EADDRINUSE" && code !== "EACCES")) throw error
        }
    }
}

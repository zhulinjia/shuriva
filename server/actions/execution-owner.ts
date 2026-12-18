// The runtime start time also distinguishes a previous process assigned the same PID on restart.
export const instance = String(performance.timeOrigin)

// Signal 0 only tests for existence. If we cannot establish that the owner exited,
// the receipt must stay in progress, never become eligible for reconciliation.
export function ownerExited(pid: number | null, owner: string | null) {
    if (pid === null || pid <= 0 || !owner) return false
    if (pid === process.pid) return owner !== instance
    try {
        process.kill(pid, 0)
        return false
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH"
    }
}

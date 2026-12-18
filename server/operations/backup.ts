import { BackupError } from "./backup-files.js"
import { runBackup } from "./backup-run.js"

try {
    console.log(runBackup(process.argv.slice(2)))
} catch (error) {
    // Database and filesystem errors may include sensitive paths, schema names or content.
    console.error(error instanceof BackupError ? error.message : "操作失败，请检查目录权限、剩余空间、实例密钥和备份完整性。")
    process.exitCode = 1
}

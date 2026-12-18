# Community 离线备份、校验和恢复

适用于同一存储版本的自部署实例。三个命令都要求显式传入完整的本地绝对路径，不自动使用当前服务的目录或环境变量。命令成功返回退出码 0，失败返回非零。

## 操作前

1. 确认实际实例目录。它包含 `shuriva.sqlite` 与 `master.key`，导入文件后还会有 `file-sources`。核对部署时设置的 `SHURIVA_DATA_DIR` 和进程工作目录。
2. **先正常停止所有读写该实例的服务、容器副本、定时任务及导入任务，等待进程退出。** 备份和恢复命令中的 `--offline` 是操作者的停服确认。命令不能替你停止进程，也不能证明没有其他进程正在访问目录。
3. 使用只有运维账号可写的本地目录。目标父目录须已存在，目标目录本身须不存在。源和目标分开存放，不使用根目录、相对路径、网络共享、符号链接、目录联接或硬链接。准备足够空间，备份和恢复各需一份完整副本，单独校验会在系统临时目录生成一份临时副本。

如果检测到 SQLite 的 `-wal`、`-shm`、`-journal` 文件或导入暂存目录，先排查仍在运行的进程和异常退出。**不要手动删除这些文件。** 如需恢复未完成的事务，在受控环境中用原版本正常启动并关闭实例，确认状态后重试。

## 创建与校验

在项目根目录执行，替换示例路径。每一次都选择一个新的备份目录。

```powershell
pnpm ops:backup "D:\Shuriva\data" "E:\Backups\before-upgrade" --offline
pnpm ops:verify "E:\Backups\before-upgrade"
```

已编译部署可直接运行服务端入口。Linux 示例使用已存在的父目录。

```sh
node dist-server/server/operations/backup.js create /srv/shuriva/data /srv/backups/before-upgrade --offline
node dist-server/server/operations/backup.js verify /srv/backups/before-upgrade
```

程序仅复制实例主库、实例密钥和主库已登记的导入快照。其他文件、外部 SQLite 业务库、MySQL、PostgreSQL、API 远程数据、原始上传文件、环境变量和部署配置都需要另外管理。外部数据库的备份与一致性由对应数据库的运维流程负责。

程序在私有暂存目录检查 SQLite 完整性、外键、存储版本、密钥匹配和各快照版本，核对复制前后的文件摘要，通过后一次性发布目标目录。备份还含 `shuriva-backup.json`，校验时会核对清单、文件集合和校验值。搬运备份后应在目标机器再运行一次校验。不要向备份目录添加文件。

**将备份按生产密钥和业务数据的敏感级别保管。** 备份包含解密实例配置所需的密钥，目录整体没有加密。清单校验可发现损坏和文件混用，不能证明来自可信来源。使用受访问控制的加密存储，限制临时目录访问，Windows 上同时核对继承的 ACL。只恢复你信任的备份。

## 恢复和切换

保持停服，在全新的目录恢复。以下两条命令按部署方式选择一条。

```powershell
pnpm ops:restore "E:\Backups\before-upgrade" "D:\Shuriva\restored" --offline
```

```sh
node dist-server/server/operations/backup.js restore /srv/backups/before-upgrade /srv/shuriva/restored --offline
```

恢复前会重新校验备份。原目录和备份均保持不变，恢复副本会清除全部旧登录会话，保留管理员、工作台、历史版本、数据源配置及操作账本。恢复不会重放写入请求，也不会回滚外部业务库。

1. 将服务的 `SHURIVA_DATA_DIR` 指向恢复后的新目录。保留原目录，禁止同时启动两个连接相同业务库的实例。
2. 核对外部数据源地址和权限。外部 SQLite 数据库仍使用保存的原路径，迁机后可能需要重新配置。
3. 启动单个实例，重新登录，检查工作台、历史版本、导入表读取和必要的只读业务查询。重新开放写操作前，核对从备份时间到恢复期间的真实交易和未决操作，避免重复提交。
4. 如需切回，先停服，改回原目录再启动。若新目录已接受更改，先保留新目录并核对差异。

若命令失败，按提示检查路径、停服状态、空间和备份完整性，避免覆盖已有目录。异常断电或进程被强制终止时，目标父目录或系统临时目录可能留下以 `.shuriva-stage-` 开头的私有暂存目录，须按敏感数据管理，不可直接用作实例。

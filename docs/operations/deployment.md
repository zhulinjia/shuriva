# Community 部署与健康检查

单实例运行，一个服务进程独占一个数据目录。源码方式见[正式自部署](../../README.md#正式自部署)。容器构建使用 Node 24 和固定版本的 pnpm，前端产物、编译后的服务端和中文提示词随镜像交付。构建需要访问依赖仓库。不要把数据、密钥或备份放入源码和静态资源目录。

## Docker Compose

在项目根目录执行以下命令。初始化管理员需交互终端。已有命名卷时跳过初始化。

```sh
docker compose config --quiet
docker compose build
docker compose run --rm shuriva node dist-server/server/admin.js
docker compose up -d
docker compose ps
docker compose exec shuriva node scripts/health.mjs
```

打开 [本机工作台](http://127.0.0.1:3000)。默认只将端口发布到宿主机回环地址。容器内使用非特权用户，命名卷挂载在 `/data`，实例位于 `/data/instance`。请保持项目名与卷名稳定。停止请使用 `docker compose stop`，删除卷会丢失实例。

可在启动目录的 `.env` 指定宿主端口 `SHURIVA_PORT`，容器内仍监听 3000。默认按浏览器 Origin 与请求 Host 核对。部署 HTTPS 反向代理时，将 `SHURIVA_ORIGIN` 设为浏览器实际访问的完整来源（不含路径和末尾斜线），设置 `SHURIVA_SECURE_COOKIE=true`。脚本开关和 API 来源清单见[环境示例](../../.env.example)。

数据库地址要能从容器网络访问。容器中的 localhost 指向容器自身。外部 SQLite 文件需要另行挂载并保持登记路径一致，文件的备份单独安排。更新镜像、换卷或还原前，先停止服务，并按[离线备份说明](backup.md)保护原卷。容器运行备份工具时，将备份目标的父目录另外挂载到可写目录，使用 `node dist-server/server/operations/backup.js` 运行相同子命令。

## 健康检查

`node scripts/health.mjs` 读取本机 `SHURIVA_PORT`，期望首页返回 HTML 和 200，匿名会话接口返回 JSON 和 401。任一条件不符时进程以非零状态退出。该检查不访问业务数据或模型。运行 `pnpm check:recovery` 会在本机临时端口复验健康检查及恢复后的查询。

无法登录时先核对浏览器地址、Host 和 Cookie 设置。服务启动失败时核对目录挂载、属主、剩余空间和密钥是否匹配。AI 请求故障请核对界面中的处理阶段和请求编号，无需提供密码、密钥或记录截图。

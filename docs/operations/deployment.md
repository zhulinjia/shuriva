# Community 部署与健康检查

单实例运行，一个服务进程独占一个数据目录。源码方式见[正式自部署](../../README.md#正式自部署)。容器构建使用 Node 24 和固定版本的 pnpm，前端产物、编译后的服务端和中文提示词随镜像交付。版本取自 `package.json`。构建需要访问依赖仓库。请从干净的源码目录构建。即使使用了构建文件清单，仍须将数据、密钥和备份放在源码与静态资源目录之外。

## Docker Compose

在项目根目录使用 Docker Compose v2。首次初始化管理员需交互终端。已初始化的实例跳过管理员命令。更换镜像前先按下文的升级步骤保护原实例。

```sh
docker compose config --quiet
docker compose build
docker compose run --rm shuriva node dist-server/server/admin.js
docker compose run --rm shuriva node dist-server/server/operations/inspect.js /data/instance
docker compose up -d --wait
docker compose ps
docker compose exec shuriva node scripts/health.mjs
```

本地体验可打开[本机工作台](http://127.0.0.1:3000)。默认只将端口发布到宿主机回环地址。容器内使用非特权用户和只读根文件系统，`/tmp` 为临时空间，命名卷挂载在 `/data`，实例位于 `/data/instance`。请保持项目名与卷名稳定。停止使用 `docker compose stop`，删除卷会丢失实例。

可在启动目录的 `.env` 指定宿主端口 `SHURIVA_PORT`，容器内仍监听 3000。默认按浏览器 Origin 与请求 Host 核对。正式部署时先由反向代理提供 HTTPS，保留浏览器的 Origin 请求头。将以下示例替换为实际来源，不含路径或末尾斜线。生产模式下，管理员未初始化、来源无效或 Secure Cookie 未开启都会阻止启动。

```dotenv
SHURIVA_PRODUCTION=1
SHURIVA_ORIGIN=https://work.example.com
SHURIVA_SECURE_COOKIE=true
```

Compose 只向应用传递列出的设置。未设置 `SHURIVA_AI_ALLOWED_ORIGINS` 时沿用实例的模型配置，显式写入 `SHURIVA_AI_ALLOWED_ORIGINS=` 会禁止模型外发。设置多个地址时用逗号分隔规范的 HTTPS 来源。每日请求数和令牌数分别由 `SHURIVA_AI_DAILY_REQUESTS` 和 `SHURIVA_AI_DAILY_TOKENS` 控制。未设置时不限，设为 0 暂停，显式留空会阻止启动。修改后运行 `docker compose up -d --wait` 重新应用设置。脚本开关和 API 来源清单见[环境示例](../../.env.example)。

分类探针默认最多核对 20 个不同值。可选的 `SHURIVA_AI_EXTENDED_FIELDS` 是 JSON 数组，按来源 UUID、物理表名和物理列名精确匹配，格式见[环境示例](../../.env.example)。省略或留空维持默认值。仅已允许 AI 取值并经核实适合分类的普通字段可选择扩展至 50 个值。超限不发送样本。该配置不授予权限，不影响已有字典复用，也不提高每轮五个字段、累计发送 100 个值的限制。修改后重启服务。

展示脚本可按需使用独立的取样探针。`SHURIVA_AI_SAMPLE_FIELDS` 默认为空，格式与上面的字段清单一致。仅将允许发送有限真实样本给当前模型的普通字段加入取样清单。服务仍会检查来源、读取权限、AI 取值权限及敏感性。分类扩展无法开启取样。修改 Compose 环境变量后重新创建服务容器使配置生效。

数据库地址要能从容器网络访问。容器中的 localhost 指向容器自身。外部 SQLite 文件需要另行挂载并保持登记路径一致，文件的备份单独安排。

## 助手每轮限制

每条用户消息启动一轮，创建、编辑和查询共用设置。默认不单独限制模型请求、工具调用和自动纠错次数。超时、连续无进展、请求和结果大小、实例每日额度仍生效。一批元数据读取只占一次模型请求，实际执行的工具逐项计数。

在启动目录的 `.env` 或进程环境中设置以下变量，进程环境优先。省略变量使用默认值。填写十进制正整数，仅 `SHURIVA_AI_REPAIRS` 允许留空或设为 0。其他空值和无效值会在打开数据库前阻止启动。修改后重启服务，使用 Compose 时执行 `docker compose up -d --wait`。

| 环境变量 | 默认值 | 含义 |
| --- | ---: | --- |
| `SHURIVA_AI_TOOL_CALLS` | 自动 | 每轮工具调用次数上限 |
| `SHURIVA_AI_MODEL_REQUESTS` | 自动 | 每轮模型请求次数上限 |
| `SHURIVA_AI_TIMEOUT_SECONDS` | 180 | 单轮超时秒数 |
| `SHURIVA_AI_EXPLANATION_SECONDS` | 8 | 失败后最后一次简短说明的最长等待秒数，受单轮剩余时间和交付预留时间约束 |
| `SHURIVA_AI_EXPLANATION_TOKENS` | 512 | 最后一次失败说明的输出 Token 上限，仍受单轮剩余额度限制 |
| `SHURIVA_AI_REPAIRS` | 不单独限制 | 省略或留空使用默认值。正整数限制每轮模型纠错次数，0 关闭模型纠错。程序仍执行绑定与校验 |
| `SHURIVA_AI_INPUT_TOKENS` | 不单独限制 | 每轮模型累计输入 Token 上限 |
| `SHURIVA_AI_OUTPUT_TOKENS` | 不单独限制 | 每轮模型累计输出 Token 上限，单次请求最多使用剩余额度 |
| `SHURIVA_AI_STALL_LIMIT` | 2 | 连续无进展的阈值。公开资料查阅、只读 SQL 或工作台提案重复失败时可在原预算内换一次策略。修改 SQL 或绑定后仍命中同一规则，不会仅因错误码相同被判为重复 |
| `SHURIVA_AI_PROMPT_KIB` | 128 | 单次动态上下文上限，单位 KiB |
| `SHURIVA_AI_REQUEST_KIB` | 4096 | 每轮累计完整请求体上限，含提示词和工具定义，单位 KiB |
| `SHURIVA_AI_TOOL_INPUT_BYTES` | 100000 | 单次工具参数字节数上限 |
| `SHURIVA_AI_TOOL_OUTPUT_BYTES` | 64000 | 单次工具返回字节数上限 |
| `SHURIVA_AI_TOTAL_TOOL_OUTPUT_BYTES` | 192000 | 每轮工具返回的累计字节数上限 |

单次限制和累计限制分别检查，先达到的限制先起作用。1 KiB 等于 1024 字节。设置 Token 限额后，发送前用完整请求字节数保守预留输入额度，并预留剩余输出额度。收到供应商的有效用量后，按输入和输出分别结算一次。缺少哪项回执，就保留哪项预留，因此可能提前停止。预留量不能作为实际计费量。实例当日用量另由 `SHURIVA_AI_DAILY_REQUESTS` 和 `SHURIVA_AI_DAILY_TOKENS` 控制。

数据源说明补全仍默认使用 90 秒和 1024 KiB。显式设置超时或累计请求体上限会同时覆盖交互助手与说明补全的对应默认值。增加上限可能增加单轮等待时间和模型费用。

交互助手根据本轮请求的实际大小和耗时估算剩余额度，调整可选资料并提示模型为交付、必要复核和纠错留出空间。停滞后的换策略机会占用一次纠错，仍受请求、时间、工具和 Token 限制。继续无效查阅或原样重复已失败的提案会停止，不会重置额度。复用失败结果不重新执行工具，模型请求仍按实际用量计入预算。

## 健康检查

`node scripts/health.mjs` 读取本机 `SHURIVA_PORT`，检查首页返回 HTML 和 200、`GET /health/live` 与 `GET /health/ready` 都返回 200 和 `{"status":"ok"}`。任一条件不符时进程以非零状态退出。存活探针只检查 HTTP 服务，就绪探针还检查本地实例元数据、密钥和管理员。服务存活但未就绪时后者返回 503。两个探针都不连接业务库或模型。运行中登录后可在实例活动中核对版本和生产设置。

`inspect.js` 仅供停服时离线预检。输出包含应用版本、当前与要求的存储版本和实例状态。`ready` 才表示当前版本可直接使用。遇到版本不匹配、密钥错误或残留 SQLite 辅助文件时暂停切换。不要手动删除辅助文件。

无法登录时先核对浏览器地址、Host 和 Cookie 设置。服务启动失败时核对目录挂载、属主、剩余空间和密钥是否匹配。AI 请求故障请核对界面中的处理阶段和请求编号，无需提供密码、密钥或记录截图。

## 停服备份、恢复与回退

升级前保留当前镜像、配置和原卷。按[离线备份说明](backup.md)停止访问实例的所有任务，核对未决操作。准备独立、已存在且仅允许运维账号和容器用户读写的备份根目录。示例使用 Linux 宿主机的 `/srv/shuriva-backups`。备份含实例密钥，应限制访问并加密保管。离线预检和校验需要在 `/tmp` 创建副本，大实例应为临时空间和目标卷预留足够容量。

```sh
docker compose stop
docker compose run --rm -v /srv/shuriva-backups:/backups shuriva node dist-server/server/operations/backup.js auto /data/instance /backups --offline
docker compose run --rm -v /srv/shuriva-backups:/backups:ro shuriva node dist-server/server/operations/backup.js check /backups 24
```

上例检查最新自动备份是否可恢复且未超过 24 小时。如需恢复，将下例中的 `shuriva-auto-完整目录名` 换为备份命令输出的目录名。用创建备份的版本恢复到尚不存在的目录。

```sh
docker compose run --rm -v /srv/shuriva-backups:/backups:ro shuriva node dist-server/server/operations/backup.js restore /backups/shuriva-auto-完整目录名 /data/restored --offline
docker compose run --rm shuriva node dist-server/server/operations/inspect.js /data/restored
```

保留原实例，创建单独的 `compose.restored.yaml` 覆盖文件指向恢复目录。后续备份、预检等命令也要使用相应的实例路径。

```yaml
services:
  shuriva:
    environment:
      SHURIVA_DATA_DIR: /data/restored
```

用 `docker compose -f compose.yaml -f compose.restored.yaml up -d --wait` 启动恢复实例。重新登录，检查实例活动、工作台和只读查询。若要切回，先用相同的两个 `-f` 参数运行 `stop` 并核对差异，再用原镜像和原配置运行 `docker compose up -d --wait`。不要用旧镜像直接打开已升级的数据目录。外部业务库不会随实例切换而回退，重新开放写操作前须核对真实业务状态。

## 容器发布验收

安装项目依赖后，`pnpm check:container:static` 检查构建清单、运行设置和手动工作流。实际验收请在独立的 Linux 测试机运行 `pnpm check:container`，或手动触发 [Community container acceptance](../../.github/workflows/container-acceptance.yml)。需要本地 Docker Engine（默认 Unix 套接字）、Compose v2、util-linux 的 `script` 和可用的依赖仓库。

脚本用随机项目名、临时卷和回环端口构建候选镜像，跳过本机的 `.env`。依次检查未初始化探针、交互创建管理员、停服版本预检、生产模式登录、重启、自动备份、试恢复、恢复到新目录和同版切回。结束时清理本次创建的项目、卷和镜像标签，不发布镜像。反向代理的实际 TLS、跨版本升级和回退仍需结合正式部署环境验证。缺少 Docker 时将容器实测列为待验收。

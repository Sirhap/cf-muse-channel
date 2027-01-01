# CF Muse Channel · Muse 微信 / 企业微信机器人

把 Muse 接入微信（WeChat）和企业微信（WeCom）。Cloudflare Workers 和 SQLite Durable Objects 负责收发文字与媒体、排队执行任务和投递回复。独立托管模式无需在电脑上常驻 Python 客户端，也不需要额外服务器；实际用量仍受 Cloudflare Free 配额限制。

[English](README.en.md) · [快速开始](#快速开始) · [管理台截图](#管理台截图) · [渠道托管](MANAGED_CHANNELS.md) · [网络审批](APPROVALS.md)

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 用微信或企微收发 Muse 消息，在手机上管理多个机器人 | [渠道托管](MANAGED_CHANNELS.md) |
| 保留现有 Python 客户端，只使用 Cloudflare 做 WebSocket 中转 | [快速开始](#快速开始) · [接入说明](CHANNEL_INTEGRATION.md) |
| 配置网络审批规则，或核对断线恢复和重复投递行为 | [网络审批](APPROVALS.md) · [测试范围](TESTING.md) |

部署后访问自己实例的 `/admin`，可管理 Muse 账号、机器人、网络审批和消息推送。

托管渠道和审批优先使用 Cookie，连接失败时尝试同一账号已配置的 Gadget。Worker 自动保存轮换后的凭证。Cookie 被撤销或失效时，需要重新登录 Muse 并导入新 Cookie。长连接断开且执行结果未知时，系统不会自动重发任务。

如果已有 Python 适配器，也可以只用 Worker 中转连接。客户端使用独立的 `DEMO_KEY`，Cookie 留在 Worker 端。接入补丁见 [CHANNEL_INTEGRATION.md](CHANNEL_INTEGRATION.md)。

```text
Python 客户端 ── HTTPS / WSS ── CF Worker ── Cookie 换证 / WSS ── Muse
       └──────────────── Noise 加密协议 ────────────────────────┘
```

旧版网页聊天、Durable Object 房间、MCP 和 hook 接入器保留在历史基线 `43ea75f`。当前网页用于运维管理。

## 管理台截图

截图使用模拟数据，点击可查看大图。

| 移动端 · 渠道托管 | 桌面端 · 账号池 |
| :---: | :---: |
| [<img src="docs/screenshots/phone-channels.png" width="240" alt="手机端渠道网关与机器人列表">](docs/screenshots/phone-channels.png) | [<img src="docs/screenshots/wide-accounts.png" width="660" alt="桌面端账号池、续期与审批状态">](docs/screenshots/wide-accounts.png) |

## 快速开始

需要 Node.js 22+、Python 3.12+，以及你自己的 Muse 凭证。依赖固定版本，协议 SDK 固定到 Git 提交。

```sh
npm ci
cp .dev.vars.example .dev.vars
python3 -m venv .venv
.venv/bin/python -m pip install -r client/requirements.txt
```

导入凭证包，只读取 `cookies.txt`、`vm_id.txt`：

```sh
python3 scripts/secrets.py import /absolute/path/muse-credentials.zip
```

导入器在 `.dev.vars` 中生成独立随机 `DEMO_KEY`，已有密钥则保留；长 Cookie 无损拆成两个 Secret，文件权限设为 0600。静态 `token.json` 不使用，ZIP 中的其它内容不执行、不读取。

也可以编辑 `.dev.vars`：`DEMO_KEY` 为 32–512 字符且不含空白，`MUSE_COOKIE` 为 `a=b; c=d` 请求头字符串，`MUSE_VM_ID` 可留空自动查询。分段 Cookie 优先于单段 Cookie。不要把真实凭证写入源码、URL 或聊天记录。

```sh
npx wrangler types --env-file .dev.vars.example
npm run check
npm test
.venv/bin/python -m unittest discover -s tests -p 'test_*.py'
npm run build
npm run dev
```

完整自动化回归使用 `npm run test:all`（含渠道断线恢复、取消确认与分片投递测试，以及本地运行时重启、实际 scheduled 事件、长任务结束标记与审批规则）；独立打包检查使用 `npm run build`。行为范围、已发现问题和 17 项线上检查见 [TESTING.md](TESTING.md)。

默认使用 `http://127.0.0.1:8787`。本地运行时的出站来自本机，不证明 CF 云端出站可用。

## 分阶段验证

另开终端，安全输入与 Worker 相同的测试密钥：

```sh
read -s DEMO_KEY
export DEMO_KEY
.venv/bin/python client/probe.py network --url http://127.0.0.1:8787
.venv/bin/python client/probe.py cookie --url http://127.0.0.1:8787
.venv/bin/python client/probe.py rpc --url http://127.0.0.1:8787
```

| 命令 | 能证明什么 |
| --- | --- |
| `network` | CF/本地 Worker 是否能收到固定 Muse 地址的 HTTP 响应，拒绝或不可达返回失败 |
| `cookie` | Cookie 换证和 Muse WebSocket Upgrade 成功；尚未证明 Noise RPC 可用 |
| `rpc` | Noise 握手后执行只读 `sessions.list`，不输出会话内容 |
| `chat` | 新建一个独立测试侧会话，发送一次消息并查询真实回复 |
| `result` | 根据已有回执查询同一会话的结果，不新建会话、不发送任务 |
| `renew` | 手动执行一次 Cookie 续期，只返回脱敏状态 |
| `status` | 查询最近认证、轮换及需重新登录的状态，不发起网络认证 |

前面三个阶段成功后再手动发送测试消息：

```sh
.venv/bin/python client/probe.py chat --url http://127.0.0.1:8787
```

默认消息只请求回复一句“CF Cookie demo 连接成功。”。提交前独占创建 `.local/chat-receipt.json`，同一文件不能再次提交；多个并发进程也只能有一个取得提交资格。结果写回采用原子替换和磁盘同步。

超时或断线后，执行只读查询：

```sh
.venv/bin/python client/probe.py result --url http://127.0.0.1:8787 --receipt .local/chat-receipt.json
```

回执保留会话、发送前历史序号和提交确认。发送前验证历史序号；只接受该用户消息之后的新回复，不把先前回复当成当前结果。同一快照中的多段完成文本会合并，仍有活动回复时继续等待；明确失败/取消返回对应终态。查询失败、结果未知或收到提交回执，都不能证明任务没有执行；不要直接新建任务重试。

`--timeout` 是等待结果的时间预算，单次网络调用可能额外耗时，超时不取消 Muse 任务。确认上次执行结果后，新的独立测试可指定新的 `--receipt` 文件。每次 `chat` 会建立新的测试侧会话，当前没有跨回合自动绑定会话或长期渠道队列。

## Cookie 自动续期

首次导入的 Cookie 作为 CF Secret 中的初始凭证。Worker 接收 Muse `/api/auth/check` 返回的 `Set-Cookie`，按服务端顺序处理“删除旧值 → 设置新值”，立即保存到专用 Durable Object 的 SQLite；随后换取 hatch token 时就使用新值。轮换后的 Cookie 不返回客户端，也不需要给 Worker 配置 CF 管理令牌。

同一账号的续期和建连串行执行，避免并发覆盖；Worker 重启后从持久化状态读取最新值，不回退到旧 Secret。更新导入的 Cookie 或 VM ID 后，种子指纹变化会触发重新初始化。

默认 Cron 为 `54 20 * * *`（UTC），即每天北京时间 04:54。连接 Muse 时同样会执行认证和保存轮换；定时任务不创建会话或发送用户消息。`GET /renewal/scheduled-status` 单独记录真正的 Cloudflare scheduled 调用，手动续期不会覆盖该记录；临时分钟级 Cron 成功不能当作每日 04:54 已经触发。有效期遵循服务端返回值，不承诺永久有效。

凭证 Worker 上的 `*/5 * * * *` 每五分钟检查自动审批和托管渠道的 alarm。两个检查独立执行，发现已启用的服务丢失 alarm 时补挂。分开部署时，由凭证 Worker 通过现有的 `MOBILE` 绑定检查渠道 Worker。

```sh
.venv/bin/python client/probe.py status --url https://your-worker.example.com
.venv/bin/python client/probe.py renew --url https://your-worker.example.com
```

明确认证 401 会标记 `needs_login=true`，停止后续自动认证，等待新凭证导入。网络失败保留 Cookie 并记录网络错误；普通 403 不直接归因为过期。可以通过管理页验证并保存新 Cookie，也可以重新上传 Secrets 后调用 `renew` 核查恢复。状态接口只返回检查/轮换时间和错误代码，不返回 Cookie、令牌或种子指纹。

部署需要 SQLite Durable Objects；默认配置创建独立的 `MuseCredentials` 类和命名空间，只用于本账号凭证，与旧项目的聊天房间无关。

## 管理台

在 Worker 的 Secret 中设置独立的 `MUSE_ADMIN_KEY`，使用 12–512 个不含空格的可打印 ASCII 字符，与 `DEMO_KEY` 和 `MANAGED_DEMO_KEY` 分开。打开自定义域名的 `/admin`，点击「登录管理」并输入管理密钥。未设置有效管理密钥时，管理路由返回 404。

登录后，浏览器视口宽度 **不超过 720px** 时显示手机界面，可通过底部导航切换四个页面。更宽的窗口沿用桌面布局，在顶部「Cookie 管理」和「渠道托管」之间切换。

| 手机入口 | 主要操作 | 桌面入口 |
| --- | --- | --- |
| 渠道 `/admin/managed` | 查看网关、会话与队列，打开机器人详情管理扫码授权、凭证和白名单。在「运行工具」中诊断网关、同步 Outbox、查看任务和投递记录。 | 渠道托管 |
| 账号 `/admin` | 新增或批量导入账号，测活、续期、调整调度策略。点账号卡片的「更多」可更换凭证、测试 Gadget 或分配渠道。 | Cookie 管理 → 账号管理 |
| 审批 `/admin#approvals` | 切换账号池的自动审批方式。选择账号后点「查询待审批」，核对目标和到期时间后可逐条「放行一次」或「永久放行」。 | Cookie 管理 → 待人工审批 |
| 推送 `/admin/managed#push` | 选择自动优选、仅微信或仅企业微信，指定目标会话并发送消息。从附加机器人详情进入推送时，只使用该机器人。 | 渠道托管 → 主动消息推送 / 渠道测试台 |

「查询待审批」只读取选中账号的列表。「立即轮询」会对池中所有启用账号执行自动审批规则。渠道分配只影响新会话，已有会话继续使用原账号和虚机。

未登录时，概览页展示最近的 Cookie 验证结果和渠道状态，页面可见时自动刷新。公开渠道接口只返回两个状态标签，读取已有快照，不会触发 Muse 请求。登录后可查看各渠道最近信号时间。150 秒内收到腾讯成功回包才显示「网关正常」，旧网关缺少回包时间时最多显示「近期已连接」。

### 添加到手机主屏幕

手机登录管理台后，首次打开会看到 Muse Relay 安装提示。也可以随时点右上角「•••」→「添加到主屏幕」。

- **iPhone** 在 Safari 中点「共享」→「添加到主屏幕」。如有「作为网页 App 打开」，启用后点「添加」。网页无法代替你完成系统确认。
- **Android** 支持安装提示的浏览器可直接打开系统确认框，其他情况下按页面教程从浏览器菜单添加。

「稍后提醒」或关闭弹窗会暂停提醒 7 天。「不再提醒」仅对当前浏览器和站点生效，清除网站数据后会重置。以独立窗口启动时不会弹出安装提示。主屏幕入口打开 `/admin`，登录仍需有效的管理会话。

删除副账号时会先停用该账号，等待进行中的凭证操作结束并确认清理。若显示「待完成删除」，请在原账号行选择「重试删除」。清理确认之前不能复用同一个账号 ID。新版本与旧账号对象交替运行时，若无法确认初始化完成，新增账号会暂时失败，待对象更新后可重试。

### 手动更换 Cookie

在「账号」中选择目标账号，点击「更多」→「更换 Cookie」。需要重新登录的账号可直接点卡片上的「更换 Cookie」。桌面端在账号所在行操作。

粘贴 Muse 请求头 `name=value; name2=value2`（可带 `Cookie:` 前缀），或导入浏览器扩展导出的 `cookies.json`，再点「验证并保存」。当前仓库版本优先读取 JSON 明细中的 Muse 域名、路径和过期时间。单行请求头缺少这些信息，只能按根路径会话 Cookie 导入。

Worker 使用候选 Cookie 换证、建立 Noise 连接并调用只读 `sessions.list`。成功时才将候选及服务端轮换结果一次写入已有 Durable Object；失败不覆盖当前凭证记录。保存和定时续期共用串行更新，之后的新建连和自动续期会使用更新后保存的 Cookie。现有连接不主动断开。保持种子 Secret 和 VM ID 不变时，重启或代码部署会继续使用已保存值；重新上传不同的 Cookie 种子或更改 VM ID 会按原规则重新初始化。

首页自动显示最近一次 Cookie 验证结果。登录后，点「当前 Cookie」旁的「显示」可查看并复制根路径 Cookie 请求头。仅用于特定 API 路径的 Cookie 不包含在内，不能用该请求头完整备份会话。60 秒后或切换页面时自动隐藏。状态接口只返回状态，页面不会回显管理密钥或网关令牌，登录会话通过 Secure、HttpOnly、SameSite=Strict Cookie 保存，8 小时后过期。服务端只保存随机会话令牌与管理密钥绑定的哈希，退出登录会立即注销当前会话，更换管理密钥会使原会话失效。无须让 Worker 持有 Cloudflare 管理令牌。停用管理入口时移除 `MUSE_ADMIN_KEY`，已保存的 Cookie 和原有续期不受影响。

## 本地 Gadget 配对

项目提供 [Muse Gadget 浏览器扩展](muse-gadget-extension/README.md)和[命令行工具](extensions/gadget-token/README.md)。配对后可以在本机验证设备凭证、Noise 连接和订阅。微信、企微托管和 Worker 审批优先使用 Cookie，连接失败时尝试对应账号的 Gadget。已有会话只接续原虚机。通用 `/ws` 使用 Cookie。

执行 `bun extensions/gadget-token/cli.ts export`。手机端进入「账号」→ 目标账号的「更多」→「添加 Gadget」，桌面端直接点账号所在行的「添加 Gadget」。粘贴导出的 `gadget-credentials.json` 全文，或选择该文件，再点「验证并保存」。Worker 会验证设备访问令牌能否发现 Muse VM。若 Muse 拒绝令牌，先用本地工具刷新、重新导出，再导入。

已配置的账号可在手机端点「账号」→「更多」→「Gadget 独立测试」，桌面端点「更换 Gadget」→「Gadget 独立测试」。测试使用该账号已保存的设备访问令牌，发现默认虚机、建立 WebSocket 和 Noise 连接、检查 `/chat/subscribe` 返回成功后立即关闭。不会使用 Cookie、刷新设备令牌、发送消息或读取聊天历史。订阅通过不代表消息发送或历史读取权限已验证。

导入成功后，由 Worker 负责轮换这一份 Gadget 凭证。每五分钟检查到期记录，成功续期后约两小时再续期。网络或服务异常会重试，Muse 明确返回 401 时暂停这一账号的续期。管理台在「更换 Gadget」中显示最近续期结果。同一个 Gadget 的刷新令牌会在续期时轮换，导入后请让 Worker 独占续期，避免同时从 Mac 扩展刷新同一份凭证。

## 部署独立 Worker

先确认 CF 账号和 Worker 名称。默认名称为 `cf-muse-cookie`，与旧的 `cf-muse-channel` Worker 区分，避免误修改旧 Durable Object 服务。

```sh
npx wrangler whoami
npm run deploy
python3 scripts/secrets.py prepare
npx wrangler secret bulk .local/worker-secrets.json
```

账号使用命名 profile 时，为相关命令加 `--profile <名称>`。不要把账号令牌放入仓库。`prepare` 的输出只保存在忽略的私有文件中，不显示 Cookie、VM ID 或密钥。

新建自定义域名部署时，复制 `wrangler.custom-domain.example.jsonc` 为本地忽略的 `wrangler.production.jsonc`，填写自己的账号和未占用的子域名，再执行。更新已有生产 Worker 时，沿用现有生产配置；不要用示例覆盖原有 Durable Object 绑定和迁移记录。

```sh
npx wrangler deploy --config wrangler.production.jsonc
python3 scripts/secrets.py prepare
npx wrangler secret bulk .local/worker-secrets.json --config wrangler.production.jsonc
```

需要同时部署多份本地配置、规避 Wrangler 版本检查挂起或在确认无在途任务后执行 Durable Object `immediate` 切版时，可使用 `scripts/deploy.py`：

```sh
# 本地打包预检（不修改线上资源）
.venv/bin/python scripts/deploy.py --config wrangler.jsonc --dry-run

# 仅维护仍然分开部署的环境时使用；单 Worker 只发布其现用配置，不使用 --all-local
.venv/bin/python scripts/deploy.py --all-local --profile <名称> --immediate --verify
```

使用部署输出的 HTTPS 地址替换上述 `--url`，依次测试 network、cookie、rpc、chat。统一入口是 <https://muse-managed.example.com/health>。请用统一入口的 API Key；以前发给旧域名的 Key 不会自动迁移。单独 Git 推送不会更改线上部署。

旧项目的 `/ws/main` JSON 协议、HTTP 房间 API、MCP 和 hook 均不再存在。新 `/ws` 使用 Noise 二进制协议；旧客户端不能直接连接。仓库替换不迁移或删除线上旧房间、消息与在途任务，也不停止原有服务。

## 接口与边界

- `GET /health`：公开健康信息，只证明 Worker 能响应。
- `POST /probe/network`、`POST /probe/cookie`：需要 `Authorization: Bearer <DEMO_KEY>`。
- `GET /credentials/status`、`POST /credentials/refresh`：需要相同鉴权，提供脱敏状态与手动续期。
- `GET /approvals/status`、`POST /approvals/poll`、`POST /probe/worker-rpc`、`GET /renewal/scheduled-status`：同样鉴权，分别提供自主审批审计、手动轮询、Worker 自己执行的 Noise RPC 和 Cron 触发记录。
- `GET /ws`：需要相同鉴权和 WebSocket Upgrade，固定连接 Muse，不接受自定义目标或 URL 凭证。
- `GET /v1/models`、`POST /v1/chat/completions`：可选的文字聊天兼容接口，供 OpenChat Connect 等客户端使用；默认关闭，使用独立聊天密钥。见 [iOS 客户端接入](IOS_CHAT.md)。
- Cookie 换证使用统一的浏览器请求头。Worker 按账号保存会话，按请求路径发送 Cookie，先发送更具体的路径。认证和唤醒虚机时仅采纳成功响应的 Cookie 更新，拒绝跨站重定向。Worker 不运行浏览器或网页脚本。
- 上游原始响应和可能包含 token 的异常不返回、不记录，错误只给阶段、HTTP 状态和固定代码。

持有 `DEMO_KEY` 就能通过你的 Muse 账号调用 RPC，不能公开分享。Cookie 认证失败时先区分网络、HTTP 拒绝和凭证问题，不能仅凭 403 就判断过期。

本地 Workers 模拟运行时使用 `2026-07-01`，与可安装的固定 workerd 版本一致；线上配置使用 `2026-11-15`。实际云端和真实 AI 验证见 [VERIFICATION.md](VERIFICATION.md)。

测试结束后，可确认账号及 Worker 名称再删除自己新建的测试 Worker；Muse 测试侧会话需另行归档。项目不申请容器或其它付费产品。

### 渠道托管的 Cloudflare Free 用量

附加机器人的微信轮询和企微长连接由主渠道 Durable Object 统一维护。各机器人仍分开保存凭证、白名单、游标和投递记录；空闲机器人不再各自维持一条常驻连接。此优化不需要外部服务器、额外绑定或新的 Durable Object 迁移。

主渠道对象仍需保持接收能力，待处理消息、断线补查及审批仍会消耗运行时长和请求。评估是否达到免费额度时，以账户侧的实际用量为准；本地模拟不能预测 Cloudflare 账单。参见 [Durable Objects 免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing/)。

协议依赖：[muse-cli 固定版本](https://github.com/nikships/muse-cli/tree/2e42aeccbef71437f4ccd4faa626414f2461be7b)，MIT；[Cloudflare WebSocket 客户端](https://developers.cloudflare.com/workers/examples/websockets/#connect-to-a-websocket-server)。


## 长任务与网络审批

Muse 的进度消息也可能标为 `completed`，默认短回复模式不能据此认定后台任务已经结束。受控长任务可传 `--completion-marker LONGRUN_FINISHED:唯一编号`，并在任务要求里约定最终回复以该标记独占一行；回执会保存它，`result` 重连查询继续等待。客户端只在最新完成消息中找到独占行标记时结束，不接受进度文本中引用未来标记。标记仅用于等待结束，任务是否成功仍要独立核查文件、运行时间、检查点和错误数。等待上限支持3600秒，超时不重发或取消远程任务。

自动审批支持见 [APPROVALS.md](APPROVALS.md)：通过 CF 读取 Muse 网络审批，按用户授权的精确站点/端口/任务来源规则提交 `allow_once`（默认）或 `allow_always`，审计先落盘、超时不重放。生产运行由 Worker 的 Durable Object alarm 自主完成，不依赖本机监听器。仓库默认关闭。启用自动审批和渠道托管时，微信或企微白名单成员的活跃私聊会话也可自动放行其他域名的安全连接。按规则模式下未匹配的请求继续待审。凭证 Worker 可另设 `AUTO_APPROVAL_ALLOW_ALL="true"`，让所有参与审批的账号按所选方式自动放行每条有效网络请求，包括任意端口和未知来源。

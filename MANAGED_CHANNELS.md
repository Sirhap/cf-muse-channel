# CF 独立渠道托管

`ManagedChannels` 将腾讯渠道接收、Muse Noise 调用、原生会话连接和回复投递放在 Cloudflare Durable Object 中。微信使用腾讯 iLink 长轮询；企业微信使用腾讯 WSS；Muse 回复使用独立 WSS 订阅唤醒，15 秒历史查询作补查。同一会话连续回合复用订阅连接，空闲读取超过 120 秒后关闭；断线重连仍然只读核对已有任务。Muse 虚机里的 Python 网关、Core 和 bridge 不参与这条链路。Muse 自身仍负责执行用户任务。

转发前清理独占一行的 `[[hatch_widget:…]]` 交互组件标记，保留正文、普通方括号和行内示例。只有组件、没有正文时给出渠道不支持显示的说明。

本版支持文字收发、图片/常规文件/6MB 内小视频双向传输（微信 AES-128-ECB / 企微 AES-256-CBC 与分片上传，入站写入 Muse 沙箱 `workspace/cf-inbound-media/`，出站识别 Muse 独立返回的图片或视频、`[[FILE:...]]` 与 `outbox.jsonl` 的 `send_file`）、微信与企微语音转文字、发送者白名单、私聊会话隔离、企微群聊隔离、非白名单审批与 Cookie 401 失效去重告警、微信主动推送缺失/拒收自动企微兜底、定时任务主动推送接口（`POST /managed/push` / `POST /admin/managed/push`）和 `/ping`、`/help`、`/status`、`/queue`、`/new`、`/stop`。微信群消息不接收；超大附件（>6MB）保留在沙箱并给出路径提示。 企微明确以 `846697` 拒收原生图片或视频消息时，会把原件作为普通附件另发一次。

## 定时任务主动推送

这里的发件箱是 Muse 虚机里的本地 `outbox.jsonl` 文件。脚本把待发给微信或企微的消息追加到文件，渠道 Worker 从上次保存的位置读取新增内容。使用这条链路无需开启邮箱或配置邮件连接器。

切换 CF 托管后原虚机 `weixin-bot` / `wecom-bot` 已停用，`ManagedChannels` 通过以下两种方式支持定时任务推送：

1. **零改虚机自动追踪（默认开启）**：固定从主账号 `primary-account` 的 Muse 虚机读取，不随新会话账号池切换。通过同一条 Noise 连接用 `POST /fs/stats` 检查 `workspace/<channel>-bot/state/outbox.jsonl` 大小，用 HTTP Range 读取新增完整行。合规的待发记录与新偏移在同一 SQLite 事务提交。全新来源首次从文件末尾接续。暂时断连或发现虚机变化时保留原进度。
2. **直推接口（可选）**：定时任务或脚本也可直接调用 `POST /managed/push`（`Authorization: Bearer <DEMO_KEY>`，JSON `{"id":"可选幂等键","channel":"auto|weixin|wecom","chat":"可选白名单接收者","text":"正文"}`）秒级送达；`channel` 为 `auto` 且未指定收件人时优先最新活跃渠道；指定私聊 ID 时仅在其所属渠道内解析，若两个渠道的白名单均包含该 ID，须明确指定渠道。群聊只走企微，并须有已验证的会话。相同 `id` 严格幂等去重。

升级已有分离部署时，先发布凭证 Worker，再发布渠道 Worker。旧发件箱偏移只有渠道归属，升级后在 `/admin/managed/status` 显示 `legacy_offset_unverified` 并等待核对。以主账号的实际发件箱与已有投递台账确定最后已处理的完整行，再用管理员权限读取 `GET /admin/managed/outbox/adopt`，取得当前主虚机 `vm_id` 和每个渠道的 `expected_offset`、文件大小。向同一路径 POST 提交 `channel`、`expected_offset`、核对后的字节 `offset` 和 `vm_id`。已核实来自同一虚机的旧待发附件可通过 `file_task_ids` 认领，每次最多 100 条。游标认领后，使用相同的 `vm_id`，将 `expected_offset` 和 `offset` 都设为当前游标，即可补录下一批。遇到 409 重新对账，保留原通知和投递记录。未核实归属前保持该渠道补扫暂停。

### 为 Muse 账号分配渠道

在「管理台 → Muse 账号池」的账号行内勾选微信、企微后点保存；新增账号时也可直接选择。可以多选，也可以一项不选。未设置过的账号和默认新增账号仍可用于两个渠道。筛选在选取新会话账号和查找备用账号之前进行；已绑定的会话不转绑，要按新配置选账号可发 `/new` 后再聊。未选任何渠道的账号仍可被非托管客户端使用。回复始终发回原渠道，渠道分配不等于跨渠道转发。

### 微信到企微的收件人绑定

已选定收件人的微信主动推送或发件箱消息，需要改走企微时，必须在「微信渠道 → 企微兜底的收件人绑定」显式填写同一人的微信 ID、企微机器人 ID 和企微收件人 ID。也可在微信渠道配置 JSON 中填写 `wecomFallbacks: [{weixinChat, wecomAccount, wecomChat}]`。源与目标都须在对应白名单，机器人 ID 必须匹配当前配置。没有有效绑定时不会猜测收件人；旧的未发送兜底记录也不会重放。未指定收件人的 `auto` 请求仍按系统配置选择初始渠道。

同一主动推送 `id` 在托管实例内返回原始投递回执，不随路由变化再发送；同一 ID 不能用于不同的推送内容或目标。

## 部署

可以在一个 Worker 中同时部署 `MuseCredentials` 和 `ManagedChannels`，使用默认配置并显式启用 `MANAGED_CHANNELS_ENABLED=true`；也可复制 `wrangler.managed.example.jsonc` 为忽略的 `wrangler.managed.local.jsonc`，填写账号、独立 Worker 名、自定义域名和已有凭证 Worker 名。后一种方式共享已有凭证 DO，只运行一份 Cookie 轮换、每日续期和自动审批，不复制轮换中的 Cookie，也不重复配置 Cron。凭证 Worker 必须保留运行。

独立托管 Worker 需要自己的 `DEMO_KEY` 和 `MUSE_ADMIN_KEY`，均通过 Secret 上传。已有凭证 Worker 的 Cookie、VM ID 和 Secret 保持原样。不要将渠道 Token、Secret 或发送者列表提交到 Git。

现有两个自定义域名可以指向同一个 Worker。两域名已有不同的客户端密钥时，在合并后的 Worker 设置 `MANAGED_PUBLIC_HOST` 为渠道域名，并把渠道原 `DEMO_KEY` 保存到 `MANAGED_DEMO_KEY` Secret。迁移存量部署时，通过 Cloudflare 的转移迁移保留 `ManagedChannels` 原有命名空间，再切换域名。 [Durable Object 转移迁移](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/#transfer-migration)

登录 `/admin/login` 后进入 `/admin/managed`，配置机器人账号、Token/Secret、允许的发送者 ID 和启用开关。配置保存在 SQLite DO，Secret 默认遮盖，管理员可主动点击小眼查看。`/admin/managed/status` 显示连接回包、任务与投递状态；这里只显示连接情况，手机收到正式回复才算端到端成功。

隔离的 `POST /admin/managed/probe-native` 使用单独的 DO 实例，连续提交三条输入到同一个 Muse 会话，不接收腾讯消息；GET 返回原生输入回执与输出记录。重复 POST 返回同一记录，不重提。它验证输入到达先后和回复同步，不校验回答内容质量，也不要求恰好回复三次。

不接管已有账号的连接预检使用已鉴权的 `POST /admin/managed/connectivity`：微信只读取认证配置，企微只做 WSS Upgrade 后立即关闭，不订阅机器人、不消费消息。它不能证明企微订阅或正式收发成功。

首次验收可先调用已鉴权的 `POST /admin/managed/probe`，再读 `GET /admin/managed/probe`。它独立创建一个 Muse 侧会话并只提交一次测试消息，不连接腾讯账号。重复 POST 返回同一回执。`succeeded` 和 `event_received=true` 分别证明真实回复与 WSS 事件；它不能代替手机验收。

## 现有账号切换

1. 先完成隔离测试、自动测试和独立 Muse 调用，两个新渠道保持未启用。
2. 核对旧接收端在途和待投递结果。设置可逆的接收端停用标记，同时让旧服务和自愈逻辑尊重标记，再停止旧微信、企微网关。保留代码、配置、凭证和账本。
3. 停止后再查在途并冻结最新微信 `sync.json`。首次提交微信配置时可带 `initialCursor`，值取冻结文件的 `buf`；游标与入站任务在同一事务提交。不得使用运行中提前读取的游标冒充冻结检查点。
4. 启用 CF 渠道，验证腾讯鉴权、成功回包和持续连接，再分别发手机消息核对任务、Muse 回复与腾讯发送回执。
5. 新旧接收端禁止同时运行。遇到问题先停 CF 接收，核对已提交任务和未知投递，再恢复旧接收端；不能直接重放未知任务。

## 故障边界

入站按原消息 ID 和会话唯一去重。连续输入立即交给同一个 Muse 会话，不在 CF 等待上一轮回答完成，也不在 CF 合并文本；输入顺序与原文保留。Muse 原生决定如何接续、合并或调度。SQLite 只保留尚未写入连接的传输回执和去重记录。正式回复先入 SQLite 发件表，再提交腾讯。每个分片有持久发送边界。企微首次上传遇到连接中断或回执超时，保留待发送状态并退避重试。原生媒体明确拒收后，备用普通附件在上传阶段失败也可退避重试。实际发送后未取得回执就断线时，该片会标为 `unknown`，禁止自动重发。缺少回执不等于没有送达。管理员取得收件人的明确确认后，可用 `POST /admin/managed/confirm-delivery` 提交 `task_id`、原 `message_id` 和 `received:true`，只核销一个短消息气泡的未知投递，留下确认来源与时间；接口不会重新发送。

提交前保存会话、历史序号和唯一设备标识。重启将中断的 `submitting` 转为 `unknown`；之后只读核对相同设备标识的用户消息，找到后核对原消息回执，绝不重提。无法确认时保留待核查记录，但不会阻止用户后续的新输入交给 Muse。替换账号或凭证前必须核对在途任务和未投递结果；仅关闭接收不受此限制。

新会话由 Muse 账号池选择账号，通过 Noise 握手后才开始创建会话。已有会话固定在原账号和虚机，Cookie 无法建连时尝试同账号同虚机的 Gadget。临时断连时保留尚未提交的消息以便重连，渠道提示可以等待或发送 `/new`。收到无法接续的提示后发送 `/new`，新会话跳过原账号，由账号池尝试备用账号。旧会话的历史、附件及已提交消息仍归原账号，积压的旧消息不会在切换后重发。

Muse 每产生一条完成的 assistant 消息，就按其消息 ID 去重并转回渠道；不等待整个会话进入 completed，也不要求一条输入对应一条回复。长任务的多段回答、连续输入后合并的一条回答，都由 Muse 原生决定。会话状态查询只用于调整补查频率，发生在回复投递之后。`/stop` 直接向 Muse 发送取消请求，后续新输入照常转交，不在 CF 等取消终态。

断线补查从已保存的 `after_seq` 正向翻页，每页最多 100 条。响应超过 RPC 上限时从原游标缩小页长，每轮最多提交 3 页。每一页的投递任务、输入回执和游标一并持久化。未完成的回复单独复查，旧未知提交从发送前的序号查回执。管理状态中的 `history_backlog` 是还有下一页的会话数，`pending_assistant` 是还在等待定稿的回复数。切回早期版本前先核对这两项及未知投递，保留 SQLite 账本。

CF 发生重启、网络断开或维护时，持久化 alarm 会重新连接渠道并核对已有任务。保活不能保证零停顿；网络和腾讯/Muse 服务仍是外部依赖。

部署时还需核对实际 DO 运行版本：Cloudflare 默认可能让活跃对象继续运行旧代码最多 5 分钟。参见 [官方代码更新策略](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)。不要仅凭 Worker 部署成功就进入账号切换；需要立即更新时，先确认没有在途提交/投递，再使用平台支持的 immediate 策略。当前固定 Wrangler 版本尚未实现该参数，可等待对象更新或使用官方 REST 部署接口，避免无依据升级依赖。

已有管理域名也可将 `MOBILE` 绑定到独立渠道 Worker 的 `ManagedChannels` 类（使用 `script_name`），并设置 `MANAGED_CHANNELS_ENABLED=true`，让原 `/admin` 与 `/channel-health` 直接读取同一份 CF 渠道状态。凭证 DO 保持原命名空间，Cron 与自动审批继续由原凭证 Worker 执行；托管开启后停止采样虚机中的旧渠道状态文件。

### 微信扫码配置

在「Admin → 渠道托管 → 微信渠道」点击「微信扫码配置」，用自己的微信扫一扫，按微信提示确认（如出现配对码，在页面输入手机上显示的数字），然后点击「保存扫码配置」。扫码和保存是两步；临时授权过期或 Worker 重启后可重新生成。首次配置只允许扫码人，并保持暂停，核对后再点击启用。同一机器人重新授权会保留已配置的权限；扫到另一机器人时不会覆盖现有配置，请返回账号列表添加。手动填 Token 仍可用。

「机器人账号」可以分别添加多个微信和企业微信机器人。新微信机器人用自己的扫码授权，企微填写机器人 ID、Secret 和白名单。旧配置仍是默认渠道；附加机器人各自保存凭证、白名单、连接、会话、队列和手动推送目标。暂停、续配和发送都在对应机器人的页面操作；已经配置的机器人 ID、白名单会回填，凭证默认遮盖，扫码不会自动开始。系统级 Outbox 和跨渠道企微兜底继续由默认渠道处理，避免多个机器人重复取件或向错误收件人发送。

入站附件的文件名按渠道、机器人、会话与完整消息 ID 生成，同一个消息重试仍使用原文件名。多个机器人若共用一个 Muse 虚机，仍共享该虚机的文件访问权限；需要权限隔离时应分开使用 Muse 账号。已保存的 Token / Secret 只在点击小眼后只读显示，不作为配置表单的值返回；手动填入新值才会替换。微信扫码返回受支持的腾讯区域节点时，收发消息也使用该节点。

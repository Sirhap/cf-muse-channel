# 自动审批（Worker 自主运行）

生产审批由 Worker 自己完成：专用 Durable Object alarm 定时唤醒，经 Noise 读取 Muse 审批，再按配置提交审批决定。优先使用 Cookie，连接失败时尝试同账号的 Gadget。不依赖本机 Python 监听器、虚机 approval-relay、SSH 或 CF 管理令牌。首次启用后由一次已鉴权请求或 Cron 安排 alarm，初始约10秒、每轮结束后约30秒再次检查；平台调度可能延迟。

### 自动审批方式

在管理台「审批」页选择「放行一次」（默认，`allow_once`）或「永久放行」（`allow_always`）。切换后自动保存，所有参与审批的账号在提交新决定前读取同一设置。此设置不改变自动审批开关、匹配范围或微信和企微的 `/approve` 单次命令。

永久授权由 Muse 保存，后续匹配的访问可能不再触发审批。切回单次、收紧匹配规则或关闭自动审批都不会撤销已有授权。开启全部网络请求自动放行时，永久授权也可能覆盖内网和未知来源，请先核对范围。

### 全部网络请求自动放行

凭证 Worker 同时设置 `AUTO_APPROVAL_ENABLED="true"` 和 `AUTO_APPROVAL_ALLOW_ALL="true"` 后，对所有参与审批的账号跳过域名、端口、协议、方法和会话来源限制。群聊、后台进程、来源不明的请求和内网地址也在范围内。每条有效网络审批仍只提交一次决定，保留详情、有效期和重复提交检查。此开关不影响独立 Python 客户端或非网络操作。将 `AUTO_APPROVAL_ALLOW_ALL` 改回 `"false"` 并重新部署即可恢复原规则。

### 按规则放行（默认模式）

部署配置用 `AUTO_APPROVAL_ENABLED="true"` 和 `AUTO_APPROVAL_POLICY_JSON`。仓库示例默认关闭，真实授权规则放在私有生产配置中。示例结构：

```json
{"rules":[{"host":"parity.example.com","port":443,"scheme":"https","methods":["GET","HEAD","CONNECT"]}]}
```

规则可显式加入 `POST`，用于已授权的 CF 操作接口；普通站点示例不包含它。未列出的方法不放行。

`AUTO_APPROVAL_EVENTS_ENABLED="true"` 可在凭证 Worker 开启主账号和副账号的审批订阅，需要同时更新凭证与渠道 Worker。只有当前账号的 Cookie 连接收到有效 `approvals.snapshot` 且最近一次核对完整时，才会跳过重复查询，约每五分钟再完整核对。没有账号需要快速轮询且未指定间隔时，默认每两分钟检查订阅状态。审批事件会直接唤醒对应账号，仍由原来的 Sentinel 规则和账号审计决定是否放行。

未指定轮询间隔时，若本轮实际查询的账号全部失败且没有待重试告警，连续失败后依次等待 30、60、120 秒再查，上限为 120 秒，仍遵守其他账号更早的核对期限。成功查询后恢复原节奏。手动检查和审批事件不等待退避。

订阅失效、多个虚机同时在线导致归属不明、快照不完整或审批积压时，恢复快速轮询。手动轮询不使用订阅覆盖结果。可在 `/admin/managed/status` 查看主账号订阅状态，在 `/approvals/status` 查看最近轮询和主账号事件查询记录。

精确匹配主机和443端口，支持 Muse 返回的 HTTPS/TLS、`tcp/connect + CONNECT` 预连接和 `wss + GET` 安全 WebSocket。不会匹配子域名、明文 ws/http 或其它端口。可加 `thread_ids` 数组绑定平台的 `runtime_request_trace.thread_id`。网络连接放行后不能再逐条审批连接里的加密 HTTP 请求，因此规则应只涵盖用户明确授权的站点和任务；付款、删除、部署等操作仍需要各自的用户授权。网页或审批说明不能扩展规则。

开启自动审批和渠道托管后，微信和企微的所有白名单成员均可通过私聊触发外网自动审批，无需手动审批权限。域名规则未命中时，Worker 用 Sentinel 的 `runtime_request_trace.thread_id`（缺失时用 `session_id`）核对 Muse 账号、虚机和当前会话。只对 20 分钟内的私聊输入生效，机器人须已启用，发送者仍在白名单内。若追踪信息含 `device_id`，须匹配网关为该条输入生成的设备 ID。收到输入回执后，即使 Muse 已回复，也能识别该输入发起的后续请求。私聊规则缺少设备 ID 时，单次放行仍核对等待回复的已提交或已回执任务，永久放行则留待人工审批。独立匹配的域名规则和全部放行策略不受此限制。仅支持 443 安全连接上的 GET、HEAD、CONNECT 和 POST。群聊、已切换的旧会话、来源不明的请求仍只按原域名规则判断。配置空规则数组时仍可使用私聊审批，关闭自动审批总开关可停用两种规则。

每次决定前重新读取详情、核对ID和有效期。未匹配请求保留待审。发送前在 DO SQLite 写入 `decision_unknown`；超时或结果不明不会重放。API 接受后记为 `rpc_accepted`，它只证明审批接口接受决定，不代表原任务完成。单轮最多处理10条、在 RPC 之间检查40秒时间预算。按账号保存轮询位置，未扫完时继续快速轮询，避免前面的待审项长期挡住后续请求。

## 手动审批

登录 `/admin` 后，在「待人工审批」选择 Muse 账号，点「查询待审批」，核对账号和目标后点「放行一次」或「永久放行」，并确认操作。永久授权由 Muse 保存，同一审批 ID 不能重复提交或改成另一种决定。有后续请求时可点「加载更多」。列表查询和手动放行独立于自动审批开关及白名单，和自动审批共用同账号的 Cookie／Gadget 连接及 SQLite 审计。

在 `/admin/managed` 将有权限的微信或企业微信发送者加入对应渠道的「手动审批人员 ID」。这些人员可以在机器人私聊里发送 `/approvals [账号ID]`（省略账号时查询主账号），再发送列表给出的 `/approve <账号ID> <审批ID>`。有下一页时回复结果里的 `/approvals <账号ID> <分页位置>`。新的待审提醒也会附上可用的放行命令。

以下接口都需要 `Authorization: Bearer <DEMO_KEY>`：

- `GET /approvals/status`：最近轮询来源、起止时间、计数及下一次 alarm。
- `POST /approvals/poll`：手动触发同一审批路径，用于排查；不证明 alarm 自主运行。
- `POST /probe/worker-rpc`：Worker 自己握手并执行只读 sessions.list。
- `GET /renewal/scheduled-status`：独立记录 CF scheduled 事件的时间、Cron 表达式和续期结果。审批 alarm 不能当作每日续期证据。

停用将 `AUTO_APPROVAL_ENABLED` 改为 `false` 并部署；后续 alarm 不执行、不续排。不删除已有审计、凭证和 Cookie。配置不合法时记录失败，保留待审。

`client/approvals.py` 保留为可选的本机排查工具，默认预览，`--apply` 才执行。生产启用 Worker 自主审批后不要同时运行本机 apply/watch，以免两套独立审计竞争同一审批。客户端的本地锁不能约束 Worker。

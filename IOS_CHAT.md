# iOS 聊天客户端接入

OpenChat Connect 等支持自定义 OpenAI 兼容服务的 App 可使用这个入口。回复由 Muse 生成，不会请求 OpenAI。这个功能默认关闭，不影响现有微信、企微、管理台或 `/ws`。

## 私人本地测试

1. 使用有权访问的 Muse 主账号配置本地 Worker。不要把真实凭证写进 Git。仅在 `.dev.vars` 中加入一个独立的 `MUSE_CHAT_API_KEY`，格式是 `mchat_` 后接 32 个随机字节的 Base64URL 编码（43 个字符）。可用 Node 的 `crypto.randomBytes(32).toString("base64url")` 生成随机部分。不要与管理、微信或中转密钥共用。
2. 用 `npm run dev` 启动。OpenChat Connect 添加自定义 OpenAI 兼容服务，填入**手机可访问的** Worker HTTPS 地址加 `/v1`，API Key 填专用聊天密钥，选模型 `muse`，关闭客户端工具和联网搜索。手机里的 `127.0.0.1` 并不是 Mac，当前线上 Worker 也不会自动启用新入口。
3. 先在终端运行 `npm run test:all`。自动化集成测试经由真实 Worker 和 Durable Object，以模拟的 Muse RPC 验证选模型、两轮聊天、不同聊天隔离和 SSE 流。实际 iPhone 和真实 Muse 需在独立测试环境另行验收。

## 从渠道托管后台生成 Key

登录后台，打开「渠道托管 → OpenChat」。卡片显示当前地址与模型；部署已配置聊天 API 时，可点「生成 Key」再点「复制 Key」。新 Key 只显示一次，不能重新查看。后台最多保留一个附加 Key，撤销后可重新生成；撤销只影响这个附加 Key，不影响部署时配置的 Key 或微信、企微。

两个 Key 共用同一个 Muse 主账号和同一套限流，不提供多用户账号隔离。撤销后，使用附加 Key 的客户端不能发起新请求；已在执行的请求不受影响。

## 接口与边界

- `GET /v1/models` 只返回 `muse`；`POST /v1/chat/completions` 支持单路文字回复、Muse 生成的图片、普通 JSON 和 SSE。图片通过 OpenChat Connect 读取的 `images` 字段返回，只从这一次会话的结构化图片展示事件取图，不从对话正文解析文件路径。显式生成图片时会短暂等待延后出现的图片。SSE 不承诺逐字延迟，不编造 token 用量。暂停或断线时仅尝试取消本次新建的 Muse 会话；不会自动重发。
- 每次请求新建独立 Muse 侧边会话，并用 App 传来的完整文本历史提供上下文。不复用相同首条消息或同一个 Key 对应的上游会话，因此新开两条聊天不会因为同名或相同开头串线。上游可能留下这些侧边会话；这里不会删除或修改旧会话，不提供原版历史同步。
- OpenChat Connect 新建聊天时并发发出的标题请求由 Worker 本地截取首句生成，不占 Muse 聊天名额。仅匹配它的标题请求格式，正常聊天仍交给 Muse。
- Muse 的交互选项会转为编号文字；不会把平台内部组件标记发到 App，也不会替人点击选项。不支持上传附件、语音、客户端工具调用、审批或 Muse 原版会话同步。Worker 只调用受限的 Muse 聊天流程，这并不关闭 Muse 自身的服务端能力或原有审批策略。
- 普通聊天只转发 `user` 和 `assistant` 的文字；App 的 `system` 与 `developer` 消息（包括 Skills 提示）不传给 Muse。明确发送工具定义、工具结果或附件的请求会被拒绝。
- 私人自用：一个已配置的 Key 对应 Worker 的 Muse 主账号。每分钟最多开始六次，同一时间只执行一条，额外两条可各等最多约 22 秒。不要把它发给不应使用该 Muse 账号的人。更换或移除这项 Secret 可撤销旧 Key；使用方无需取得 Cookie 或管理密钥。公开多人版仍需要独立的账号隔离和权限设计。

# Muse Gadget Credential Exporter

macOS 上的 Edge／Chrome 扩展。用于蓝牙配对、查看本机状态、验证 Muse 连接、刷新设备令牌，以及导出一份可上传到 Worker 的 JSON。

## 安装

1. 在项目根目录执行 `python3 muse-gadget-extension/install.py`。需要 Git、Bun 和 macOS Xcode Command Line Tools。安装器会安装固定版本的 SDK，并为 Edge 和 Chrome 注册本机助手。
2. 在 `edge://extensions/` 或 `chrome://extensions/` 开启开发人员模式，选择「加载解压缩的扩展」，选中 `muse-gadget-extension/`。
3. 点击工具栏的 **Muse Gadget Credential Exporter**。配对页面会保留蓝牙进度。

安装器会把当前终端已有的代理环境变量写入仅本机用户可读的配置。代理地址变更时，重新执行安装命令。替换源码目录后也需要重新注册本机助手。使用浏览器自定义资料根目录时，将对应的 `NativeMessagingHosts` 清单复制到该根目录下。

## 配对与导出

1. 在扩展页面打开 Muse SDK Token 控制台。输入自己的 Token，已有本机 Token 时可留空。
2. 点击「开始配对」。在 Muse 手机 App 开启开发者模式后，从「设置 → 设备 → 添加设备」选中页面上显示的设备。有 Wi-Fi 提示时选择「使用当前连接」。
3. 成功配对或刷新后会自动生成 `gadget-credentials.json`。已有配对可直接点「导出 JSON」。用「在 Finder 中显示」定位，再到 Worker 对应账号里手动上传这一个文件。
4. 「验证连接」检查 VM、Noise 和订阅。验证无需刷新令牌，也不会发送聊天消息。
5. 需要换设备时，点「重新配对」。只有新设备验证并导出成功后，才会切换当前凭证，原配对会备份在本机。

文件保存在 `~/.config/cf-muse-channel/gadget/`。原始配对数据和导出文件都由本机助手保存。扩展页面只接收设备状态和配对进度。可继续使用 [命令行工具](../extensions/gadget-token/README.md)。

凭证交给支持自动续期的 Worker 后，请由 Worker 独占刷新。需要另一个客户端同时使用时，为它单独配对一个 Gadget。

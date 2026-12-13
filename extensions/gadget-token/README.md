# Muse Gadget 取证与验活

这是 CF Muse Channel 的本地 Gadget 工具。配对沿用 [muse-mobile-channels 的配对流程](https://github.com/Sirhap/muse-mobile-channels/blob/main/extensions/gadget-token/README.md)及其使用的 [wong2/muse-client](https://github.com/wong2/muse-client) SDK（Apache-2.0）。SDK 下载到 Git 忽略的 `.local/`。本工具独立于 Worker 的 Cookie 认证。

## 安装 SDK

在项目根目录运行，需要 Git 和 Bun 1.4.4。macOS 配对还需要蓝牙和 Xcode Command Line Tools。

```sh
mkdir -p .local/reference
git clone https://github.com/wong2/muse-client.git .local/reference/wong2-muse-client
git -C .local/reference/wong2-muse-client checkout --detach 1043c1687234593d1308245c62afcfe23be37b91
git -C .local/reference/wong2-muse-client apply ../../../extensions/gadget-token/sdk-https-preflight.patch
git -C .local/reference/wong2-muse-client apply ../../../extensions/gadget-token/sdk-noise-agent.patch
bun install --cwd .local/reference/wong2-muse-client --frozen-lockfile
bun install --cwd extensions/gadget-token --frozen-lockfile
```

补丁让配对预检和 Noise 验活使用当前进程配置的代理。更新已安装的 SDK 时，只应用尚未应用的补丁。WebSocket 遵循 `WSS_PROXY`、`ALL_PROXY` 和 `NO_PROXY`。

## 配对与测试

1. 登录 [Muse Gadget 控制台](https://gadgets.muse.ai/settings/sdk-tokens)，为这次配对创建 SDK Token。
2. 执行 `bun extensions/gadget-token/cli.ts pair`，在隐藏输入提示里粘贴 SDK Token。也可通过 `--sdk-token-file` 指向权限为 `0600` 的本地文件。
3. 在 Muse 手机 App 开启开发者模式，进入 **Settings → Devices → Add Device**，选择终端显示的设备名称并确认。Wi-Fi 选 **Use current connection**。macOS 若弹出蓝牙权限提示，点允许。手机需要能访问 `hatch-api.meta.ai` 才能取得设备凭证。
4. 执行 `bun extensions/gadget-token/cli.ts verify`。它用已配对的设备凭证发现 VM、连接 Noise 并打开后立即关闭订阅。它不会发送消息或刷新令牌。

默认的配对目录是 `~/.config/cf-muse-channel/gadget`，可以用 `--credentials <目录>` 指定已有目录。`status` 仅检查本地文件。测试配对需要演练轮换时，先运行 `refresh`，再运行 `verify`；`refresh` 会替换已保存的设备凭证，因此需要所有使用方共用同一份存储。

本版本使用系统文件锁串行化配对、刷新与导出（macOS / glibc Linux）；进程退出时系统会自动释放锁。不要手动删除凭证目录旁的 `.<目录名>.gadget-write.lock`。升级期间不要并行运行旧版本 CLI；旧 `pair.lock` 的进程仍在运行或无法核实时，本工具会停止写入。

`pairing.json`、`identity.json` 和 `sdk_token` 保存在凭证目录中。请把该目录放在仓库外，凭证值只输入控制台、隐藏终端提示或私有文件。

## 导入 Worker 管理台

配对或刷新成功后会自动生成同目录下的 `gadget-credentials.json`。也可在项目根目录运行 `bun extensions/gadget-token/cli.ts export` 重新导出。这份文件权限为 `0600`，终端只显示文件路径。到管理台对应账号下点「添加 Gadget」，选择该文件并验证保存。也可以使用 [Muse Gadget 浏览器扩展](../../muse-gadget-extension/README.md)配对和导出。

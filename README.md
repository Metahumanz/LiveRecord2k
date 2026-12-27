# 哔哩录播 2K

哔哩录播 2K 是一个在本机运行的哔哩哔哩直播录制工具。它提供 WebUI 界面，可以添加直播间、监听开播、录制源流、保存弹幕记录，并在需要时生成带弹幕的视频。

后端使用 Node.js，前端使用 Vite 和 React。普通用户不需要理解这些实现细节，只要启动应用并打开浏览器页面即可使用。

## 适合谁

- 想保存哔哩哔哩直播源流的用户。
- 想同时保留无弹幕录像和弹幕记录的用户。
- 想在录制后生成带弹幕视频或剪辑片段的用户。
- 想在 Windows、搭载 Apple 芯片的 Mac、Linux 服务器或 ARM64 设备上用浏览器界面管理录制任务的用户。
- 想在 NVIDIA Jetson 上使用硬件解码、CUDA Scene 和硬件编码能力的用户。

## Windows 快速开始

### 普通用户下载哪个文件

打开 GitHub Release 页面后，一般只需要看这几个附件：

- 新用户推荐下载 `bili-record-2k-setup.exe`：这是免管理员权限的单用户 Windows 安装器，双击安装后从开始菜单启动。
- 配置了 MSIX 发布源后，推荐下载 `BiliRecord2K.appinstaller`：Windows App Installer 会在后台或后续启动时静默更新；首次安装需要受信任的签名证书。
- 不想安装或想便携使用时，下载 `bili-record-2k-webui.zip`：解压到固定文件夹，双击里面的 `BiliRecord2K.exe` 启动。
- `update.json` 是应用内更新检测用的清单文件，不需要手动下载或打开。

浏览器窗口关闭不会停止录制。只要后台服务还在运行，监听和录制会继续工作；右下角托盘图标可用于重新打开界面或退出后台服务。

### 免安装包启动

1. 解压 `bili-record-2k-webui.zip`。
2. 打开解压后的文件夹。
3. 双击 `BiliRecord2K.exe`。
4. 浏览器会自动打开 WebUI。

### 开发环境启动

```powershell
cd C:\VScodework\LiveRecord2k
npm install
npm run dev
```

启动后会自动打开：

```text
http://127.0.0.1:3263
```

## macOS 本机安装和更新

支持搭载 Apple 芯片的 Mac，系统需要 macOS 14 或以上。构建需要 ARM64 Node.js 24、Xcode 命令行工具和钥匙串中的 Apple Development 签名身份。多个签名身份可通过 `MACOS_SIGN_IDENTITY` 指定证书名称或指纹。

```sh
npm ci --ignore-scripts
npm run build:macos -- --install
open "$HOME/Applications/BiliRecord2K.app"
```

应用内置 Node.js、FFmpeg 和 FFprobe。菜单栏可以打开 WebUI、查看后台日志或退出。关闭浏览器后录制继续运行。新安装的默认保存目录是 `~/Movies/哔哩录播2K`，配置保存在 `~/Library/Application Support/BiliRecord2K`。已有 macOS 源码运行配置会从原配置目录继续读取。

首次安装完成后，正式新版可以从 WebUI 的“软件维护” → “版本更新”直接检查、下载和安装。有录制、合并、烧录、预览或导出任务时可选择“结束后更新”，也可开启每 6 小时自动检查。安装完成后应用会在原路径重新启动，配置和录像继续使用原来的目录。

GitHub Release 会提供 Mac 更新包和 Ed25519 签名清单。应用在本机验证清单、SHA-256、版本及架构，再用钥匙串中现有的 Apple Development 身份为新版签名。固定的应用标识和签名身份用于沿用已有的 macOS 授权。更新无需 Apple 公证或每次重新构建。钥匙串签名身份需要保持可用，首次访问受保护的目录仍遵循 macOS 的授权流程。

开发者可以用 `npm run build:macos -- --stage-update` 将自己的新版构建放进本地更新源，用于本机测试。

## 第一次使用

1. 进入 `录制配置`。
2. 点击 `扫码登录`，用哔哩哔哩 App 扫码并确认。
3. 在 `录像保存目录` 里选择一个空间充足的文件夹，例如：

```text
C:\Users\你的用户名\Videos\哔哩录播2K
```

4. 点击 `保存录制配置`。
5. 进入 `直播间`。
6. 输入直播间房间号，例如 `22625025`，点击 `添加`。
7. 点击房间卡片里的 `刷新`，确认标题、主播和直播状态正确。
8. 如果想等待开播提醒，点击 `监听`。
9. 如果直播间已经开播，点击 `录制`。
10. 录制结束时点击 `停止`，应用会生成录像文件和弹幕记录。

## 常用操作

### 添加直播间

打开 B 站直播间页面，从地址里复制数字房间号：

```text
https://live.bilibili.com/22625025
```

把 `22625025` 填到 `直播间` 页右上角输入框，点击 `添加`。

### 开启监听

“监听”只负责保持直播弹幕服务器连接、刷新直播状态和发送通知；“自动录制”是独立开关，只有同时开启后，收到开播推送才会立即准备录制。设置中的 HTTP 轮询间隔只作为推送断线或漏消息时的兜底。

### 开始录制

直播间显示 `直播中` 时，可以点击 `录制`。录制期间可以关闭浏览器窗口，后台服务会继续录制。

开启监听后，直播流意外中断且房间仍在直播时，后台会在上一段收尾期间尝试续录。点击 `停止` 可以取消正在选流或等待重连的任务，本场不会再次自动开始录制。房间下播后会重新允许下一场自动录制。

如果管理页与后台断线，页面会标明当前显示的是上次状态。重连后会自动刷新，远程管理会话已失效时需要重新登录。

### 生成弹幕视频

录制结束后，房间卡片会显示 `生成字幕` 和 `生成弹幕视频`。也可以在 `剪辑导出` 页面选择历史录像，导出纯净片段或弹幕视频片段。

Windows 暂时只对不足 5 分钟的录像执行自动烧录。更长的录像仍保留原始视频、弹幕和头像，可以在房间卡片上手动生成弹幕版，或在 `剪辑导出` 里选择需要的区间。

在 `剪辑导出` 页可以先选择“当前默认”、互动卡片、聊天气泡或极简字幕预设；互动卡片可直接在视频预览上拖动位置、拖动右下角缩放，并可设为之后自动烧录和新导出的默认样式。“当前默认”继续读取该录像的 `.danmaku.css`，因此不会改变已有样式文件的效果。

### 剪辑和字幕

可以从历史记录选择源视频，也可以输入录像库内的文件路径。拖动时间轴上的标记调整入点、播放点和出点。选中标记后，用方向键按视频帧率微调，按住 Shift 再按方向键每次调整一秒。时间输入支持毫秒，例如 `00:01:23.417`。

- **纯净片段**默认优先快速封装。MP4 会保留从前一个关键帧开始解码所需的数据，播放器通常会隐藏入点前的画面，出点附近可能多几帧。MKV 入点偏离关键帧时会自动转码选段。
- **精确剪辑**会重新编码选定范围的音视频，耗时和画质可能有所变化。分享前若需排除选段外的画面，建议开启此选项并复核成片。该选项仅对本次选择的纯净片段生效，需要可用的 FFmpeg 编码器。
- **生成四套 Scene 轨 + MKV** 会生成四个独立的 ASS 文件，并将当前选择的字幕轨与原音视频一起封装到 MKV 中。封装时直接复制音视频流。字幕和封装文件保存到原录像旁边。

### 打开输出目录

在 `总览`、`剪辑导出` 或 `录制配置` 页面点击 `打开目录`，可以直接打开录像保存文件夹。

## 输出文件

一次录制通常会生成这些文件：

```text
123456_anchor_title_20260627_142000.clean.mp4
123456_anchor_title_20260627_142000.danmaku.jsonl
123456_anchor_title_20260627_142000.danmaku.avatars.json
123456_anchor_title_20260627_142000.danmaku.avatars/
123456_anchor_title_20260627_142000.danmaku.ass
123456_anchor_title_20260627_142000.danmaku.mp4
```

- `.clean.mp4`：无弹幕原始录像，默认最终文件。
- `.danmaku.jsonl`：弹幕和互动事件记录。
- `.danmaku.avatars.json`：录制期间捕获的头像清单；烧录优先从这里读取，不再等到烧录时才按 UID 查询。
- `.danmaku.avatars/`：与清单配套的本地头像图片，文件名包含 UID 和内容摘要；清单和目录按同一录像分段生成，续录合并时会合并到最终录像旁边。
- `clean 视频（通常为 .clean.mp4）`、`.danmaku.jsonl`、`avatars.json / avatars 目录`：重新生成弹幕成片所依赖的原始素材；它们共同构成弹幕 Scene 的输入，不是只有 ASS 才是真相。
- `.danmaku.ass`：根据弹幕记录生成的派生字幕文件。
- `.danmaku.mp4`：烧录弹幕后生成的派生成片。
- `.recording.mkv`：MP4 模式录制中的临时文件，正常停止并封装成功后会自动删除。

如果某个源流无法封装成 MP4，可以在 `录制配置` 里把最终输出容器切换为 MKV 后再试。

## 缓存和自动清理

服务成功监听端口后会检查配置目录中的缓存版本。升级、降级、格式变化或缺少版本标记时，只清理 `preview-cache` 中的 HLS 预览目录，含有其他文件的目录会保留。已完成录像的有效预览在同版本重启后可以复用。

录制中的临时预览是打开时的快照。再次点击“临时录像”可刷新。快照连续 10 分钟没有播放请求后会被回收，暂停较久需要重新打开。后台重启时也会清理上次遗留的临时快照。清理不会删除原始录像。

0.3.0 以前的“导出前修复源流”功能还可能遗留体积很大的 `repair-cache`，其中常见 `source.remux.*` 和 `source.repaired.mp4`。当前版本已经不再使用这项缓存，启动时只要检测到配置目录下这个精确的废弃目录，就会将其整体删除。

默认配置目录如下：

- Windows：`%APPDATA%\BiliRecord2K`
- Linux systemd 安装：`/var/lib/bili-record-2k/BiliRecord2K`
- Linux 手动运行：`$XDG_CONFIG_HOME/BiliRecord2K`，未设置时为 `~/.config/BiliRecord2K`

自动合并保留源视频、弹幕和头像。每次任务用独立的 `cleanupId` 跟踪临时文件，重启后会重试未完成的清理。历史合并残留可以在 `软件维护` 中扫描，核对文件后再确认清理。如果扫描后文件发生变化或有其他任务在使用，程序会保留受影响的分组，请重新扫描。

主配置 `settings.json` 缺失或损坏时，服务会尝试读取同目录的 `settings.json.backup`。两份都无法解析时，服务会停止启动并保留原文件。Linux 重装时如果只剩备份，安装脚本也会继承已有配置。

## 画质和登录

- 高画质源流通常需要登录。
- `清晰度优先级` 表示优先请求，不保证一定能拿到对应清晰度。
- 开播初期暂时没有目标清晰度时，会先录制当前能拿到的最佳画质，并周期性检查和切换到后续出现的 2K/4K。
- 开启 `H.265 优先` 后，应用会优先选择 H.265 源流；实际编码仍以 B 站返回结果为准。
- 自动合并会按时间顺序将规格一致的相邻续录分段无损拼接。遇到分辨率、帧率或编码变化时，会分组输出并保留落单的分段。手动合并时可以选择统一规格，生成一条成片。
- 合并前会逐段扫描视频和音频时间轴，合并后再复查一次。发现某段音视频时长差或累计漂移时，会改用安全转码，并把每段音频补齐或裁到对应视频长度；检查结果会写入日志和录像技术详情。
- 带弹幕视频需要重新编码，因为弹幕已经画进画面。

## 通知和后台

应用会通过后台服务产生事件。Windows 桌面版可由托盘程序显示系统通知；Windows 和 Linux 都可由服务端发送通用 Webhook，浏览器关闭后仍然有效。

托盘图标支持：

- 单击：打开主界面。
- 右键：打开主界面或退出程序。
- 鼠标悬停：查看监听、录制、弹幕视频生成和端口状态。

开机自启可以在 `录制配置` 里开启。开启后会写入当前用户的 Windows Run 注册表项，并以后台方式启动。

### 通用 Webhook

在 `录制配置` 的“监听与通知”区域填写接收地址、按需填写 Bearer Token，启用并保存后，再点击 `发送 Webhook 测试`。默认只允许公网 HTTPS 地址，并阻止 DNS 解析到本机、私网或保留地址；确实需要向内网接收器发通知时，必须显式开启“允许 Webhook 访问私有网络”。Webhook 不跟随重定向。

服务端按事件发生顺序发送 `POST application/json`。接收端返回任意 2xx 状态码即视为成功；超时或非 2xx 会有限重试，最终失败会写入应用日志，但不会阻塞录制、合并或烧录任务。可用事件类型：

- `live.started` / `live.ended`
- `recording.started` / `recording.completed` / `recording.failed`
- `burn.started` / `burn.completed` / `burn.failed`
- `test`（只在手动测试时发送）

示例请求体：

```json
{
  "id": "1722600000000-1",
  "event": "recording.completed",
  "title": "录制结束",
  "message": "主播 / 直播标题 可烧录事件 1234 条",
  "occurredAt": "2026-08-02T12:00:00.000Z",
  "source": {
    "name": "BiliRecord2K",
    "version": "0.4.0"
  },
  "data": {
    "roomId": "123456",
    "roomTitle": "直播标题",
    "anchor": "主播",
    "fileName": "123456_anchor_title.clean.mp4",
    "eventCount": 1234
  }
}
```

配置了 Token 时，请求会带上 `Authorization: Bearer <Token>`。Token 只保存在服务端配置中，不会通过 WebUI 状态接口回传，也不会写入设置导出文件。各通知事件开关同时控制 Windows 通知和 Webhook。

## 局域网访问

默认只允许本机访问：

```text
http://127.0.0.1:3263
```

如果要从同一局域网的其它电脑打开 WebUI：

1. 进入 `软件维护` -> `运行信息`。
2. 设置至少 8 位的远程访问密码；用户名默认是 `admin`。
3. 将 `监听地址` 改为 `外部网络 0.0.0.0`。
4. 保存运行配置并重启后台服务。
5. 在其它电脑浏览器中打开：

```text
http://本机局域网IP:3263
```

例如：

```text
http://192.168.1.23:3263
```

如果其它电脑无法打开，请检查 Windows 防火墙是否允许该端口入站访问。远端会先看到独立登录页；会话使用 HttpOnly Cookie，连续登录失败会被临时限速。只有直接连接 loopback、使用 loopback Host 且没有任何转发 Header 的请求才免认证，本机反向代理也不会继承本机豁免。公网使用时必须在前面配置 HTTPS 反向代理，不建议直接暴露明文 HTTP 端口。

## Linux / ARM64 / Jetson 安装

普通 x64/ARM64 Linux：
程序会安装 FFmpeg、字体和通用 GStreamer 依赖。

NVIDIA Jetson：
BiliRecord2K 不会安装或替换 JetPack/L4T、NVIDIA 驱动和 NVIDIA 专有 GStreamer 插件。
这些组件必须由设备已有的、彼此匹配的 JetPack/L4T 环境提供。

安装器会安装：

- GStreamer tools/base/good
- FFmpeg
- 字体等通用依赖

不会主动 `apt install`：

- `nvidia-l4t-*`
- JetPack
- NVIDIA 驱动
使用一键安装脚本时，会安装 FFmpeg、字体以及 GStreamer tools/base/good 等通用依赖。

直接安装 `.deb` 时，由 Debian 包声明并安装其运行所需的基础依赖。

JetPack/L4T、NVIDIA 驱动和 NVIDIA 专有 GStreamer 组件，在两种方式下都不会由 BiliRecord2K 替换或跨版本安装。

正式发布会同时提供 Debian 安装包和通用 systemd 压缩包。两种包都自带 Node.js 运行时，服务器只需要能安装 `ffmpeg` 等系统依赖。

### 一键自动安装

在支持 systemd 的 Linux 云服务器执行：

```bash
curl -fsSL https://raw.githubusercontent.com/Metahumanz/LiveRecord2k/main/scripts/install-linux.sh | sudo sh
```

脚本会在首次安装时交互询问并确认一次 WebUI 管理密码，并选择监听 `127.0.0.1:3263`（默认，仅本机）或 `0.0.0.0:3263`（所有网卡）；其余步骤自动完成：识别发行版和 CPU 架构、安装依赖、读取最新 Release、验证 Ed25519 官方签名、选择 Deb 或通用包、复验 SHA-256、写入鉴权配置、启用 systemd、启动服务并检查 `/api/state`。签名校验使用 OpenSSL 1.1.1 也支持的 Ed25519 EVP 接口，不要求 OpenSSL 3.x。重装时若没有显式传入配置变量，会沿用已保存的监听地址、端口、管理用户名、自动更新设置和密码 hash。

安装包默认通过 `https://gh-proxy.com/` 镜像下载；版本、包名、架构与 SHA-256 必须匹配内置公钥验证过的官方签名清单，镜像下载失败或内容不匹配时会自动回退 GitHub 官方源。可以指定其他兼容的 GitHub 代理前缀，或关闭镜像直连：

```bash
# 改用其他镜像
curl -fsSL https://raw.githubusercontent.com/Metahumanz/LiveRecord2k/main/scripts/install-linux.sh \
  | sudo env BILI_RECORD_DOWNLOAD_MIRROR=https://ghfast.top/ sh

# 关闭镜像，直接从 GitHub 下载
curl -fsSL https://raw.githubusercontent.com/Metahumanz/LiveRecord2k/main/scripts/install-linux.sh \
  | sudo env BILI_RECORD_DOWNLOAD_MIRROR=direct sh
```

脚本不会擅自修改云厂商安全组或主机防火墙；外部无法访问时，需要自行放行对应 TCP 端口。公网长期使用仍应配置 HTTPS 反向代理。

无桌面环境的 Linux WebUI 会隐藏原生目录选择、打开文件管理器、Windows 通知和桌面进程退出等操作，并提供由服务端后台发送的通用 Webhook。路径需要填写服务器上的绝对路径，服务重启、停止和日志查看通过 `systemctl`、`journalctl` 完成。远程扫码登录成功后，页面只显示登录状态，不会把 Cookie 明文回传到浏览器。

无人值守安装可以预先传入密码：

```bash
curl -fsSL https://raw.githubusercontent.com/Metahumanz/LiveRecord2k/main/scripts/install-linux.sh \
  | sudo env BILI_RECORD_AUTH_PASSWORD='替换成至少8位的密码' sh
```

无人值守安装，或重装时需要改为让局域网/公网客户端直连，可显式监听所有网卡：

```bash
curl -fsSL https://raw.githubusercontent.com/Metahumanz/LiveRecord2k/main/scripts/install-linux.sh \
  | sudo env BILI_RECORD_HOST=0.0.0.0 sh
```

### Debian / Ubuntu

从 GitHub Release 下载与服务器架构一致的 `.deb`，然后运行：

```bash
sudo apt install ./bili-record-2k_版本_amd64.deb
# ARM64 服务器将 amd64 换成 arm64
sudo systemctl status bili-record-2k
```

### 其他使用 systemd 的 Linux

```bash
mkdir bili-record-2k-install
tar -xzf bili-record-2k_版本_linux_x64.tar.gz -C bili-record-2k-install
# ARM64 服务器将 x64 换成 arm64
cd bili-record-2k-install
sudo ./install.sh
sudo systemctl status bili-record-2k
```

安装器会创建无登录权限的 `bili-record-2k` 系统用户，程序安装到 `/usr/lib/bili-record-2k`，配置保存在 `/etc/bili-record-2k`，录像和运行状态保存在 `/var/lib/bili-record-2k`，受控更新队列位于 `/var/lib/bili-record-2k-updates`。非一键安装第一次执行时会在安装日志中只显示一次随机管理员密码；不会长期保存明文密码文件。

服务默认只监听 `127.0.0.1:3263`。可以通过 SSH 端口转发访问，也可以让 Caddy/Nginx 反向代理到这个地址并提供 HTTPS。首次安装环境文件位于：

```text
/etc/bili-record-2k/environment
```

普通安装包只在首次 bootstrap 时从这个环境文件迁移 Host、Port、管理用户名和密码；之后以 WebUI 持久化设置为准，密码只保留 scrypt hash，环境文件会删除这些明文项。一键安装器在显式传入这些变量时会做一次受控覆盖，方便重装或重设管理密码；没有显式传入时保留原值。修改持久化配置后可重启并查看日志：

```bash
sudo systemctl restart bili-record-2k
sudo journalctl -u bili-record-2k -f
```

如果需要在首次安装后改为监听所有网卡，请在 WebUI 的“软件维护”页修改监听地址为 `0.0.0.0`；不要继续编辑 bootstrap 环境变量。反向代理部署应在同页填写实际直连代理的 IP/CIDR（本机 Caddy/Nginx 通常填 `loopback`）作为可信代理，仅可信直连代理的 `X-Forwarded-*` 才参与客户端地址和 HTTPS 判断；可信代理不会获得免认证权限。这时仍应只通过防火墙开放 HTTPS 反向代理端口，不应把明文 WebUI 直接暴露到公网。

0.4.0 以后新录像根目录使用 setgid 与组可写权限，systemd 服务使用 `UMask=0007`。录像目录改到挂载盘时，需要让 `bili-record-2k` 用户或组拥有目标目录写权限；保存自定义路径、启动录像库和开始新录像时，应用会将其配置的录像根目录节点规范为当前服务组的 `2770`。这个操作严格只作用于根目录本身，安装、升级和运行时都不会递归 chmod/chown 历史子目录或录像；若现有根目录不属于服务用户而无法安全修改，应用会要求管理员只修正该目录节点后再开始新录像。一键安装完成前还会以实际 systemd 服务用户 `bili-record-2k:bili-record-2k` 对最终录像目录创建临时目录、写入、读取并删除测试文件；SMB/CIFS 挂载失败时安装会停止，并提示检查 `uid`、`gid`、`file_mode` 与 `dir_mode`，而不是等到开始录制才报错。

### Jetson 硬件编码

ARM64 包启动时会实际检查 FFmpeg 的文字绘制、ASS 滤镜和 HTTPS 输入支持。当前内置的 `ffmpeg-full` 需要系统提供 `GLIBC_2.38`。内置版本无法启动或缺少所需能力时，服务会保留系统 FFmpeg 并记录原因。可用的录制协议、滤镜和编码器以对应机器的探测结果为准。

Jetson 导出有三个能力层级：兼容路径是 `CPU decode / FFmpeg Scene → I420 → nvvidconv → nvv4l2 encoder`；硬件解码/编码路径使用 `nvv4l2decoder`、`nvv4l2h264enc` 或 `nvv4l2h265enc`；完整 CUDA Scene 生产路径是 `NVDEC → NVMM → CUDA Scene → NVENC`。当前真实生产日志中的完整链路为 `Jetson nvv4l2decoder → CUDA Scene（NVMM）→ Jetson nvv4l2h265enc`。

启动时会依次进行能力探测、CUDA Scene runtime probe、视觉一致性门禁和当前真实录像约 5 秒的 preflight，通过后才正式使用连续 NVMM 链。preflight 失败时，正式任务从 0 开始直接走兼容链；正式 NVMM 已经运行较长时间后失败时，会停止任务并保留明确错误，不会偷偷把整部长录像从 0 重新 CPU 渲染。


正式 NVMM 在前 5 秒内失败时仍允许兼容链回退一次；超过 5 秒后失败会停止任务，并在“软件维护”中保留脱敏的导出失败诊断报告。

桌面 NVIDIA 使用 NVENC 导出弹幕版时，当前样式和三种兼容样式在本机视觉自检及片段预检通过后，会将透明弹幕纹理上传给 CUDA，与视频帧合成后直接交给 NVENC。字形和头像纹理仍由 CPU 准备。片段预检失败会在正式导出前切换到 CPU 合成，实际使用的后端可在导出进度中查看。

### systemd 与自动更新

安装包会启用以下单元：

```text
bili-record-2k.service         主录制服务
bili-record-2k-update.path     监听经过校验的更新请求
bili-record-2k-update.service  使用 root 安装更新并重启主服务
```

Linux 安装版默认每 6 小时检查一次更新。存在录制、合并、烧录、导出或预览任务时会等待任务结束；空闲后下载与当前平台、架构和安装方式匹配的包。独立 root updater 不信任普通服务进程提交的包和 SHA，而是使用安装包内公钥验证官方 Ed25519 签名，再复查签名绑定的包名、SemVer、架构、SHA-256 与包内元数据。更新队列父目录由 root 持有，root 写入状态和日志时拒绝符号链接并使用原子替换；pending/processing/error/success 状态可在重启后恢复。自定义或未签名更新源只能手动安装，默认不能交给 root 自动更新。

卸载 Debian 包时使用 `sudo apt remove bili-record-2k`。通用包使用解压目录中的 `sudo ./uninstall.sh`。两种卸载方式都会保留 `/etc/bili-record-2k`、`/var/lib/bili-record-2k` 和更新队列，避免误删配置、录像或待恢复状态。

## 常见问题

### 浏览器关了，录制会停止吗？

不会。浏览器只是控制界面，后台服务仍会继续录制。需要退出时，请右键托盘图标选择退出，或在 `软件维护` 中点击 `退出后台服务`。

### 为什么拿不到 2K 或 H.265？

清晰度和编码由 B 站接口返回结果决定。登录、高画质优先级和 H.265 优先可以提高拿到目标源流的概率，但不能保证一定成功。

### 为什么有 `.recording.mkv`？

MP4 模式下，为了降低异常中断造成损坏文件的风险，录制时会先写入临时 MKV。停止录制后再封装为最终 `.clean.mp4`。

### 录像盘取消挂载后，为什么会打开其他目录？

选择或打开路径前会先限时检测当前盘符。原目录已删除时会打开最近仍存在的上级目录；整个盘符断开时会回退到 Windows 系统盘，并显示警告。这个回退只影响本次选择或打开操作，不会自动改写已保存的录像目录；需要在录制配置中选择新目录并保存后，新录制才会改用该目录。

### 弹幕视频为什么生成比较慢？

弹幕视频必须重新编码。

Jetson 上可以在任务进度中查看实际 pipeline。显示 `CUDA Scene（NVMM）` 时正在使用原生 NVMM 路径；显示 `BiliRecord2K ffmpeg-full Scene Graph` 时表示正在使用兼容渲染路径。

### 修改端口后为什么没生效？

服务端口需要保存运行配置并重启后台服务后才会生效。默认端口是 `3263`。

## 开发与构建

开发启动：

```powershell
npm run dev
```

构建发布包：

```powershell
npm run build
```

测试分组：

```bash
npm test
npm run test:integration
npm run test:package
npm run test:hardware
npm run test:all
```

- `npm test`：快速逻辑/合同回归。
- `test:integration` 包括服务端变量检查、本地 HTTP-FLV 与 WebSocket 直播模拟、断流续录、HLS 分片、字幕子进程、合并、队列与文件生命周期检查。这组测试使用临时目录和回环端口，无需 B 站账号。
- `test:package`：Linux/MSIX 包与更新逻辑。
- `test:hardware`：真实 GPU/Jetson 硬件专项；普通 CI 不要求真实硬件。
- `test:all`：开发者主动执行的完整合集。

Windows 回归和媒体 smoke 测试固定使用 FFmpeg 6.1.1。默认读取 `release/webui/bin/ffmpeg.exe`，尚未构建时读取 `npm ci` 安装的 `ffmpeg-static`。可用 `FFMPEG_BIN` 指定同版本的文件路径。版本不符或二进制不可用时，测试会报出来源和路径后退出。

Linux 构建必须在 Linux x64/arm64 构建机运行：

```bash
npm ci
npm run build:linux
```

构建产物：

```text
dist/
release/webui/
release/webui/BiliRecord2K.exe
release/webui/BiliRecord2K.Service.exe
release/bili-record-2k-setup.exe
release/bili-record-2k-webui.zip
release/bili-record-2k-版本-x64.msix
release/BiliRecord2K.appinstaller
release/bili-record-2k_版本_amd64.deb
release/bili-record-2k_版本_arm64.deb
release/bili-record-2k_版本_linux_x64.tar.gz
release/bili-record-2k_版本_linux_arm64.tar.gz
release/install-linux.sh
release/update.json
```

普通 CI：
Linux/Windows quick、Linux integration，以及按路径触发的 Package checks。

Release workflow：
指定媒体回归、TypeScript/Vite 构建、FFmpeg smoke、Windows 包构建、Linux x64/ARM64 原生构建与包结构验证，以及 Ed25519 update manifest 生成和复验。Release workflow 不会再次运行全部 `npm test`。


如果不想构建结束后自动打开资源管理器，可以设置：

```powershell
$env:BUILD_NO_OPEN=1
npm run build
```

临时指定端口：

```powershell
.\release\webui\BiliRecord2K.exe --port=3264
npm run dev -- --port=3264
```

临时允许局域网访问：

```powershell
.\release\webui\BiliRecord2K.exe --host=0.0.0.0 --port=3264
npm run dev -- --host=0.0.0.0 --port=3264
```

## 项目结构

```text
src/client/   React/Vite 前端界面
src/server/   本地 Node.js 后端、录制、弹幕、预览和更新逻辑
scripts/      构建脚本、安装器脚本和 Windows 托盘启动器脚本
assets/       应用图标等静态资源
dist/         Vite 前端构建产物
release/      可运行发布包、zip 和安装器
```

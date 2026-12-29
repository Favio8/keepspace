<div align="center">

<img src="apps/desktop/src-tauri/icons/icon.png" width="108" height="108" alt="KeepSpace Logo" />

# KeepSpace

**把此时此地，留给十年后的自己。**  
*开源、本地优先、十年后依然能打开的 3D 高斯泼溅（3DGS）空间记忆相册。*

**[English](README.md)** · 简体中文

[![License](https://img.shields.io/badge/License-Apache--2.0-D97706?style=flat-square)](LICENSE)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri%20v2%20%7C%20Windows%20x64-1C1917?style=flat-square)](#windows-桌面安装版零依赖开箱即用)
[![Mobile](https://img.shields.io/badge/Mobile-Expo%20%7C%20Android%20%26%20平板-57534E?style=flat-square)](#移动伴侣与出门远程访问)
[![3DGS](https://img.shields.io/badge/3DGS-SPZ%20v3%20%7C%20SH3%20%7C%20RGBA16F%20HDR-E07A12?style=flat-square)](#3dgs-重建算力引擎)
[![Storage](https://img.shields.io/badge/Storage-Vault--First%20零锁死-292524?style=flat-square)](#vault-first-开放归档格式)

</div>

---

**KeepSpace** 把手机随手拍摄的一段环绕视频，重建成可以自由漫游、永久归你所有的 3D 空间记忆——无论是毕业前最后一晚的寝室、搬离前的实验室，还是旅途转角的小店。电脑负责重建与开放归档，手机自动缓存几 MB 的 `.spz` 模型，离线或飞行模式也能秒开漫游、聆听环境声并留下 3D 记忆锚点。

## 下载 KeepSpace 1.0.0 预览版 1

| 平台 | 直接下载 | 签名状态 |
| --- | --- | --- |
| Windows x64 | [Windows 安装包（EXE，25.25 MiB）][windows-installer] | 未签名 |
| Android | [安卓测试版（APK，86.16 MiB）][android-apk] | 使用 Android 调试证书签名 |

[查看发布说明和 SHA-256 校验值](https://github.com/Favio8/keepspace/releases/tag/v1.0.0-preview.1)

[windows-installer]: https://github.com/Favio8/keepspace/releases/download/v1.0.0-preview.1/KeepSpace_1.0.0_x64-setup.exe
[android-apk]: https://github.com/Favio8/keepspace/releases/download/v1.0.0-preview.1/KeepSpace_1.0.0_Android-test.apk

## 升级与恢复

本节适用于当前源码。上面的预览版 1 下载链接仍指向历史发行包。本轮改动见 [30 项修复和验证记录](docs/INTEGRITY.zh-CN.md)。

请一起更新电脑与手机。旧版空间可直接读取。新版本会写入额外字段，严格校验旧格式的程序需要同步升级。升级前请停止节点，独立备份整个相册和数据目录。未完成的原片可能保存在 `vault/_captures/` 或旧版 `data/recordings/`。

- 在电脑侧栏的「待恢复原片」重试中断的计算。进入「重新生成」可恢复模型历史版本。若相机轨迹无法可靠对齐，打开「锚点列表」，选择「待定位」并点选新位置。
- 手机长按相册卡片，可离线重命名或导出 ZIP 分享包。分享前检查锚点文字和照片内容。原片和精确位置字段不会打包。
- 默认关闭 Colab。主动选择云端训练会发送抽帧图片及稀疏点云，可能消耗付费配额。异常退出后请核对会话状态。
- 手机在电脑确认原片并成功发布正式模型后才自动清理录像。失败或取消时可以导出原片。删除电脑空间默认保留原片，彻底删除需要单独确认。
- 手机每个空间显示最多 100 个锚点。新增内容超限时请打开「锚点列表」处理草稿。旧版未同步的删除操作可能需要在「节点与设置」中确认。
- 电脑恢复旧备份后，手机保留本机副本。请先导出需要保留的内容，再在「节点与设置」中选择重下。手动清除缓存后，须再次点开空间才会下载模型。
- 源码和安装版使用不同的路径基准。安装版请参考 [专用配置模板](apps/desktop/standalone.env.example)。相册目录和任务数据目录必须彼此独立。

[归档与备份说明](docs/VAULT_SPEC.md) · [跨端接口](docs/CONTRACTS.md) · [34 项整改与验收记录](docs/RELIABILITY.zh-CN.md)

## 为什么选择 KeepSpace？

- **十年后依然能打开（Vault-First 零锁死）**：每个空间都是 `vault/{id}/` 下独立自包含的普通文件夹，内含开放 `manifest.json`、标准 Niantic **SPZ v3** / `.ply` 模型、`ambient.m4a` 环境音、封面图、照片附件与原始视频 `raw/`。即便删除 SQLite 数据库重启服务，全部相册也能 100% 自动扫描恢复。
- **不挑显卡的真实 3DGS 重建**：无需昂贵的 NVIDIA 独显——内置 `BrushEngine`（WebGPU/DX12/Vulkan）在普通 Windows **Intel 核显**轻薄本上即可完成真实 3DGS 重建；也支持按需切换 **Colab 云端 GPU（`gsplat` A100/L4/T4）** 极速出图。端到端支持 **SH0–SH3** 视角相关光照、**RGBA16F HDR** WebGL2 渲染、训练中渐进预览与模糊/低配准自动熔断。
- **25 MB 零依赖 Windows 原生桌面端**：基于 **Tauri v2（Rust）** 构建，安装包内置精简可重定位 CPython 3.12 运行时与 Worker，拥有定制无边框暖画廊标题栏、系统托盘常驻、统一注册表静默自启，以及退出前 32 秒优雅停机（自动安全关闭活跃云端 GPU 任务）。
- **口袋离线 3D 相册 + 智能多路回连**：Android / 平板客户端内置拍摄引导（陀螺仪防抖提示 + 环境音录制开关）、5 MiB SHA-256 分片断点续传、空间微动展示与 3D 记忆锚点（文字 + 照片），支持 **USB / 局域网 / Tailscale / Cloudflare HTTPS 隧道** 自动故障转移。
- **保留原始素材，面向未来重算**：原始视频永久留存在 `raw/`（且即使重建失败也会安全保留原片不丢失）。几年后换了更强显卡或更新算法，一键重算即可升级画质，并完整保留你的全部锚点与照片。

---

## 系统架构

```mermaid
flowchart LR
    subgraph Mobile["Android / 平板客户端 (Expo + React Native)"]
        M1["引导拍摄 + 陀螺仪提示 + 环境音开关"]
        M2["5 MiB SHA-256 分片断点续传队列"]
        M3["离线本地 Vault + 内嵌 3DGS WebView"]
    end

    subgraph Transport["安全传输层"]
        T1["USB 直连 · 家庭局域网 · Tailscale · Cloudflare HTTPS"]
        T2["Token 鉴权 · 鉴权前限流 · HMAC 签名 /vault/*"]
    end

    subgraph Desktop["Windows 原生桌面端 (Tauri v2 Rust + WebGL2 控制台)"]
        D1["暖画廊桌面界面 + 自定义标题栏 + 系统托盘"]
        D2["Worker 守护进程 + 看门狗 + 优雅停机"]
    end

    subgraph Worker["本地算力节点 (FastAPI + Python 3.12)"]
        W1["Vault-First 扫描器 & SQLite 易失任务队列"]
        W2["插件化引擎：Mock / Brush (核显) / gsplat (Colab)"]
    end

    subgraph Vault["vault/{space_id}/（唯一数据真理源）"]
        V1["manifest.json · scene.spz · ambient.m4a · cover.jpg · attachments/ · raw/"]
    end

    Mobile <--> Transport <--> Worker
    Desktop <--> Worker
    Worker <--> Vault
```

---

## 快速上手

### Windows 桌面安装版（零依赖开箱即用）

[下载 Windows x64 安装包][windows-installer]，双击运行即可。无需安装 Python、Node.js、Rust 或克隆代码仓库。

1. 从桌面快捷方式或开始菜单打开 **KeepSpace**。
2. 首次启动会自动在空相册中放入交互式演示 3D 空间（「大四 402 寝室」），立即可体验 3D 漫游、环境音与记忆锚点。
3. 点击窗口右上角 `×` 会最小化到右下角**系统托盘**，家中电脑继续在后台服务手机上传与查看。右键托盘图标可一键打开**「手机配对与出门远程」**、重启算力节点、开关开机静默自启、打开相册目录或安全退出。

| 数据目录 | 独立安装版 | 源码仓库版 |
| --- | --- | --- |
| **相册目录（Vault）** | `%LOCALAPPDATA%\KeepSpace\vault` | `<repo>\vault\` |
| **配置文件（`.env`）** | `%LOCALAPPDATA%\KeepSpace\.env` | `apps/worker/.env` 优先于 `<repo>\.env` |
| **队列、配对令牌与工具** | `%LOCALAPPDATA%\KeepSpace\data` | `apps/worker/data/` |
| **启动日志** | `%LOCALAPPDATA%\KeepSpace\launcher.log` | `apps/worker/data/launcher.log` |

> **运行时发现优先级**：`KEEPSPACE_ROOT` → 可执行文件/当前目录祖先中的仓库 → 安装包内置独立运行时（`resources/bundle/`）→ `%APPDATA%\KeepSpace\workspace.txt`。独立安装版默认内置 `MockEngine` 供秒级体验；如需真实 3DGS 重建，可随时在 `.env` 中启用 `brush` 或 `gsplat`。

### 从源码一键启动（Windows / macOS / Linux）

安装 **[Python 3.11+](https://www.python.org/downloads/)** 与 **[Node.js 22.13+](https://nodejs.org/)**，以便运行包含内存 SQLite 的手机端测试。

```powershell
# Windows 11：直接双击 start.bat，或在终端执行：
.\start.bat
```

```bash
# macOS / Linux
chmod +x start.sh && ./start.sh
```

一键脚本会自动初始化 `.env`、创建 `apps/worker/.venv`、构建 Web 3D 控制台、启动算力节点、打印真实局域网地址（自动跳过虚拟/VPN 网卡）与配对二维码，并自动打开 **`http://127.0.0.1:8787`**。

### Docker 一键自托管（Linux / NAS）

```bash
# 在 .env 中设置 ADVERTISED_HOST 为宿主机局域网 IP，PORT 为外部端口。
# 确保 KEEPSPACE_UID / KEEPSPACE_GID 对两个挂载目录可写。
docker compose up -d --build
docker compose logs -f keepspace-worker
```

---

## 3DGS 重建算力引擎

KeepSpace 采用插件化引擎架构，从零硬件秒级演示到核显本地重建，再到云端高画质训练均可自由切换：

| 引擎 | 运行硬件 | 典型耗时 | 画质与能力 | 数据流向 |
| --- | --- | --- | --- | --- |
| **`mock`** | 任意 CPU | **< 2 秒** | 内置演示 3DGS 空间，跑通全链路 | 100% 本地 |
| **`brush`** | Windows Intel 核显 / AMD / NVIDIA（WebGPU/DX12/Vulkan） | 约 10–15 分钟（7,000 步，50 万高斯） | 真实 3DGS、**SH1–SH3**、COLMAP 去畸变、第 1750 步渐进预览、**SPZ v3** 压缩（~4–10× 更小） | 100% 本地 |
| **`gsplat`** *（可选）* | Google Colab 云端 GPU（**A100 / L4 / T4**，经 WSL CLI） | 约 2–4 分钟（最高 30,000 步） | 旗舰 MCMC 正则化、仿射曝光补偿、**SH3**、留出视角 PSNR 评估 | FFmpeg/COLMAP 在本机完成；仅上传抽帧 JPEG 与稀疏点云*（绝不上传原视频、音频或整个 Vault）* |

### 一键开启 Windows 本地核显重建（`BrushEngine`，免 CUDA）

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install_engines.ps1
```

脚本会自动安装 **FFmpeg**、**COLMAP（无 CUDA CPU 版）** 与 **ArthurBrussee/brush（Windows WebGPU 版）**，并写入 `.env` 开启 `RECONSTRUCTION_ENGINE=brush`。均衡预设默认采用 **80 帧**、长边 **1280 px**、**50 万高斯**、**7,000 步**、**SH1** 及自动线程数 `COLMAP_MAX_THREADS=0`（逻辑核数减 2，限制 4–12）。若视频严重模糊（清晰帧 `< 20`）或配准失败，引擎会快速熔断并给出明确原因（`ERR_TOO_BLURRY` / `ERR_SFM_LOW_REGISTRATION`）。

### 开启可选云端加速（`gsplat` via Colab WSL）

1. 在 Windows 安装本地 FFmpeg、COLMAP 与 WSL 2，在目标 WSL 发行版中安装并登录 `google-colab-cli`（确认 `colab version` 与 `colab sessions` 正常）。
2. 在 `.env` 中设置 `RECONSTRUCTION_ENGINE=gsplat`、`COLAB_ENABLED=true`（默认 `COLAB_GPU=A100`，配额不足自动回退 `L4`/`T4`，支持脱离式训练与自动租约恢复）。
3. 退出程序请使用托盘菜单**「退出 KeepSpace」**，桌面端会向本机节点发送鉴权优雅停机请求并等待最长达 32 秒完成云端会话停止；如遇断电或网络中断，重启 KeepSpace 或在 WSL 执行 `colab sessions` 即可核对清理。

---

## 移动伴侣与出门远程访问

[下载安卓测试版 APK][android-apk] 并安装到手机或平板。在电脑端打开「手机配对与出门远程」，再用安卓端扫描二维码完成配对。

- **引导拍摄**（`apps/mobile`）：实时陀螺仪移速/抖动提示、可持久化的**环境声录制开关**、GPS 自动地点命名以及引擎/画质预设切换。
- **分片断点续传**：5 MiB 分片 + 逐片/整文件 SHA-256 校验，遇网络波动或 `410 ERR_UPLOAD_EXPIRED` 自动退避重建会话续传，支持开启「仅在家中 Wi-Fi 上传」防流量偷跑。
- **离线 3D 查看器**：内置单文件离线 WebGL2 查看器（`embed.html`），支持 **SPZ v3 / PLY / SPLAT**、**SH0–SH3**、**RGBA16F HDR**、大文件分片流式加载、环境音柔和淡入、8 字形空间微动展示，以及按空间串行锁保护的双向 **Memory Pins（3D 锚点文字 + 照片）** 同步。
- **出门在外也能连回家里电脑**：
  - **Cloudflare Tunnel（一键 HTTPS）**：在桌面端打开**「手机配对与出门远程」**即可一键安装 `cloudflared` 并启动临时 HTTPS 隧道（也可通过 `CLOUDFLARE_TUNNEL_TOKEN` + `REMOTE_PUBLIC_URL` 绑定固定域名，支持开启防休眠值守），无需公网 IP 或路由器端口映射。
  - **Tailscale 私有组网**：在电脑与手机登录同一 [Tailscale](https://tailscale.com/) 账号，KeepSpace 会自动识别 Tailscale IPv4 并写入 v2 配对二维码，外出自动无缝切换。

---

## Vault-First 开放归档格式

每个空间记忆都以开放目录结构保存在 `vault/{space_id}/`（完整 Schema 见 [docs/CONTRACTS.md](docs/CONTRACTS.md) 与 [docs/VAULT_SPEC.md](docs/VAULT_SPEC.md)）：

```text
vault/
└── space_20261224_a1b2c3/
    ├── manifest.json          # 元数据、重建信息、初始相机视角、3D 记忆锚点数组
    ├── scene.spz              # Niantic SPZ v3 量化 3DGS 模型（或 scene.ply）
    ├── cover.jpg              # 自动构图封面图
    ├── ambient.m4a            # 可选 15–30 秒无缝循环环境音
    ├── attachments/           # 锚点挂载的 2D 照片附件
    └── raw/                   # 原始拍摄视频（留存用于未来重算）
```

---

## 安全与隐私设计

- **鉴权前强限流**：登录/签名失败计数在密码学校验**之前**拦截（`429 ERR_RATE_LIMITED`），采用 4096 键 LRU 上限，并仅在回环+活跃隧道（或可信代理）条件下采信 `CF-Connecting-IP`。
- **HMAC 签名媒体与私有缓存策略**：所有 `/vault/*` 访问必须持有有效 Token、`HttpOnly; SameSite=Strict` 会话 Cookie 或短期 HMAC-SHA256 `?exp=&sig=` 签名链接，并统一返回 `Cache-Control: private, no-cache`、`Vary` 与 `X-Content-Type-Options: nosniff`。
- **本机回环独占优雅停机**：Tauri 桌面端每次启动注入随机 `KEEPSPACE_SHUTDOWN_SECRET`，确保只有本机宿主进程可触发优雅排空与云端 GPU 停止，局域网与公网隧道均无法调用。
- **桌面与移动端加固**：Tauri v2 严格 CSP 与外部导航拦截（防止拖拽网页链接劫持窗口）、附件上传 Pillow 图片魔数校验、重建失败自动保留唯一原始录像，以及 Android `allowBackup="false"` 防明文令牌随系统云备份泄露。

---

## 仓库目录结构

```text
keepspace/
├── start.bat / start.sh              # 一键开箱启动入口（Windows / macOS / Linux）
├── apps/
│   ├── desktop/                      # Tauri v2 Rust 原生桌面端、托盘、看门狗与 NSIS 打包
│   ├── worker/                       # FastAPI + Python 3.12 算力节点（Mock / Brush / gsplat）
│   └── mobile/                       # Expo React Native Android / 平板移动客户端
├── packages/
│   └── viewer/                       # 跨端 Vite + TS + WebGL2 3DGS 引擎、桌面控制台与 embed.html
├── samples/demo_scene/               # 内置离线 3DGS 演示空间
├── scripts/
│   ├── stage_desktop_bundle.py       # 打包精简可重定位 CPython 3.12 + Worker 独立运行时
│   ├── install_desktop_shortcut.ps1  # 桌面/开始菜单快捷方式与统一注册表自启管理
│   ├── install_engines.ps1           # Windows 一键安装 FFmpeg + COLMAP + Brush
│   ├── start.ps1 / check_env.ps1     # Windows 引导启动与环境自检脚本
│   ├── start_usb_dev.ps1             # USB ADB 极速直连隧道 + 启动 Worker
│   ├── generate_demo_splat.py        # 纯 Python 生成标准 3DGS PLY 模型
│   └── e2e_verify.py                 # 端到端闭环自动验收脚本
├── docs/
│   ├── PRD.md                        # 产品需求文档（Single Source of Truth）
│   ├── CONTRACTS.md                  # 跨端冻结契约（Vault / HTTP API / WebView Bridge）
│   └── VAULT_SPEC.md                 # 开放归档格式说明
├── .env.example
└── docker-compose.yml
```

---

## 开发者构建与全量回归测试

### 1. 构建 Windows 零依赖独立安装包（NSIS）

```powershell
# 准备干净的 Python 3.12 虚拟环境
uv venv --python 3.12 apps/worker/.venv
uv pip install --python apps/worker/.venv/Scripts/python.exe -r apps/worker/requirements.txt

# 构建 Web 控制台并自动整理独立运行时打包 NSIS 安装程序
npm --prefix packages/viewer ci
npm --prefix packages/viewer run build
npm --prefix apps/desktop ci
npm --prefix apps/desktop run build
```

构建产物位于 `apps/desktop/src-tauri/target/release/bundle/nsis/KeepSpace_1.0.0_x64-setup.exe`（约 25 MB）。

### 2. 同步移动端内嵌查看器与启动 Android 客户端

```powershell
npm --prefix packages/viewer run build:embed
npm --prefix packages/viewer run sync:mobile

# 启动 Expo Android 开发或使用 USB 直连
cd apps/mobile && npm install && npx expo start --android
```

### 3. 运行全栈自动化测试套件

```powershell
# Worker 严格单测与安全回归（警告视为错误）
apps/worker/.venv/Scripts/pytest.exe apps/worker/tests -v -W error

# 端到端闭环验证（断点续传 -> 重建 -> 锚点附件 -> 删 SQLite 零丢失恢复，6/6）
apps/worker/.venv/Scripts/python.exe scripts/e2e_verify.py

# 重新构建两种查看器。浏览器联调自行创建临时相册。
npm --prefix packages/viewer run build:all
npm --prefix packages/viewer run verify -- --with-worker

# Desktop Rust 单元测试与格式校验
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --check

# Mobile 业务回归与 TypeScript
npm --prefix apps/mobile test
npm --prefix apps/mobile run typecheck
```

---

## 已知边界与演进路线

- **光学材质限制**：大面积镜面、玻璃幕墙、纯白无纹理墙面及持续走动的人群仍可能产生浮噪（拍摄页已内置极简引导提示）。
- **相对尺度坐标**：一期安卓采集不强依赖 ARCore 深度 API，重建场景采用重力对齐归一化坐标，支持自由漫游与 3D 锚点，暂不支持绝对米制测距。
- **V2 路线图**：局部高斯点隐私擦除（屏幕文字/快递单）、同一空间跨年份时间滑块对比，以及 macOS / iOS 原生封装。

---

## 开源协议

基于 [Apache-2.0](LICENSE) 协议开源。你的所有空间记忆始终归存于个人 `vault/` 目录；仅在你主动启用云端训练（`gsplat`）或远程隧道（`Cloudflare` / `Tailscale`）时才会产生设备外数据传输。

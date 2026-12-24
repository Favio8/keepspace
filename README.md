# KeepSpace

> **开源、本地优先、十年后依然能打开的 3D 空间记忆相册**  
> **An open-source, local-first 3D Gaussian Splatting spatial memory album built to last a decade.**

KeepSpace 把手机拍摄的视频变成可以漫游的 3D 空间，留住毕业前的寝室、搬离前的实验室或旅途中的街角。电脑负责重建和归档，手机可以离线查看。默认演示和 Brush 本地重建都在自己的设备上运行。可选的 Colab 云端训练会上传部分重建素材，详见下方说明。

---

## 核心特性 | Highlights

- **Windows 原生桌面版**使用 Tauri v2，安装后即可打开相册并体验演示空间。也可以从源码启动浏览器控制台。
- **Vault-First 零锁死归档（Zero Lock-In）**：每个空间记忆都是 `vault/{id}/` 下独立自包含的文件夹（`manifest.json` + 标准 `.spz`/`.ply` + `ambient.m4a` + `cover.jpg` + `attachments/` + `raw/`）。删除 SQLite 数据库并重启服务，数据 100% 自动扫描恢复。
- **不挑显卡的插件化算力引擎**：内置 `MockEngine`（秒级跑通全链路演示）与 `BrushEngine`（`FFmpeg` 拉普拉斯清晰度选帧 → `COLMAP` CPU 位姿解算 + 多子模型择优 → `ArthurBrussee/brush` WebGPU/DX12/Vulkan 训练 → 重力 Y-up 对齐 + Niantic **SPZ v3** ~4–10× 量化压缩），无需 NVIDIA CUDA，Windows 11 Intel 核显实测 ~15 分钟即可完成 4K 实拍重建并导出仅 `~5.7 MB` 的移动端模型。
- **保留原始素材，支持“未来重算”**：原始视频归档在 `raw/`，未来换更强算法或独显机器后可一键重算并自动 `.bak` 备份旧模型，完整保留你的文字与照片锚点。
- **空间记忆锚点（Memory Pins）与环境音**：在 3D 空间物体表面点击放置发光琥珀金锚点，挂载文字日记与 2D 照片；进入空间自动淡入 15–30 秒无缝循环环境音。
- **跨端共享 3D 查看器**：`packages/viewer` 一套代码同时服务**桌面 Web 控制台**与**安卓/平板 App 本地离线 WebView（单文件 `embed.html`）**，断网/飞行模式依然秒开。
- **分片断点续传与局域网/Tailscale 同步**：5 MiB 分片上传 + SHA-256 完整性校验 + 断网续传；扫码配对局域网节点，出门在外开启 Tailscale 即可把旅途空间传回家里电脑重建。

---

## Windows 桌面安装版 | Tauri v2 + NSIS

运行构建产物 `KeepSpace_*_x64-setup.exe`，按当前 Windows 用户安装。从开始菜单打开 KeepSpace，首次启动会在空相册中放入演示场景。点击关闭按钮会收起到系统托盘，左键托盘图标可重新打开。通过右键菜单可配对手机、重启算力节点、打开相册目录或查看日志。

**独立运行时（方案二）**随安装包分发 Web 查看器、CPython 3.12、Worker 运行依赖和示例数据。用户无需安装 Python、Node.js、Rust 或克隆仓库。Windows 需要 WebView2，缺少时默认安装程序会联网下载。演示使用 `mock`，真实重建所需的 FFmpeg、COLMAP、Brush 或云端工具另行安装。

| 内容 | 独立安装版 | 仓库版 |
| --- | --- | --- |
| 相册默认位置 | `%LOCALAPPDATA%\KeepSpace\vault` | 仓库根目录下的 `vault\` |
| 配置 | `%LOCALAPPDATA%\KeepSpace\.env` | `apps/worker/.env` 优先于仓库根目录 `.env` |
| 队列、缓存和配对令牌 | `%LOCALAPPDATA%\KeepSpace\data` | `apps/worker/data/` |
| 启动日志 | `%LOCALAPPDATA%\KeepSpace\launcher.log` | `apps/worker/data/launcher.log` |

安装版无需手动创建配置。需要修改时，只写入要覆盖的项，建议为 `VAULT_DIR` 和 `DATA_DIR` 使用绝对路径。安装目录下的 `bundle/.env.example` 包含针对源码布局的相对路径，直接整份复制会改变数据位置。修改端口后请完全退出并重新打开桌面版。

- **运行时选择**依次检查 `KEEPSPACE_ROOT`、可执行文件所在目录及其祖先、当前目录及其祖先、安装目录下的 `bundle/`，最后读取 `%APPDATA%\KeepSpace\workspace.txt`。仓库需同时具有 `apps/worker/run.py` 和 Worker 虚拟环境。找不到时可查看 `%APPDATA%\KeepSpace\launcher.log`。
- **连接与退出**优先使用系统环境变量 `PORT`，再读取上表配置和运行时根目录的 `.env`，默认端口为 `8787`。桌面版会复用已通过健康检查的外部节点，退出或重启时只管理自己启动的进程。启动检查最长 30 秒，运行期间每 8 秒检查一次托管进程。退出请用托盘的「退出 KeepSpace」，给节点留出清理时间。
- **开机静默自启**使用当前用户的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 中的 `KeepSpace` 值。旧版启动文件夹的快捷方式会迁移并清除。升级或卸载前请先退出程序并备份相册。正常卸载会移除启动项，个人相册独立于程序资源，请自行管理备份。

## 从源码启动浏览器版 | Source Quick Start

只需提前安装 **[Python 3.11+](https://www.python.org/downloads/)** 与 **[Node.js 20+ LTS](https://nodejs.org/)**（Windows 用户可用 `winget install Python.Python.3.12 OpenJS.NodeJS.LTS` 一行装好）：

### Windows 11
克隆仓库后，**直接双击根目录的 [`start.bat`](start.bat)**（或在终端运行）：
```powershell
.\start.bat
```

### macOS / Linux
```bash
chmod +x start.sh
./start.sh
```

一键启动脚本会自动完成全部准备工作：
1. 自动从 `.env.example` 生成 `.env`（默认 `MockEngine`，秒级体验完整流程）；
2. 自动创建 `apps/worker/.venv` 并安装依赖；
3. 自动构建桌面 3D Web 控制台（`packages/viewer/dist`）；
4. 启动本地算力节点，在终端打印本地地址、真实局域网地址（自动避开 Clash/VPN/虚拟网卡）与配对二维码；
5. 自动打开浏览器访问 **`http://127.0.0.1:8787`** —— 直接漫游内置的「大四 402 寝室（演示空间）」并尝试打 3D 记忆锚点！

> **手机局域网扫码连不上？** 先确认设备位于同一可信的专用网络，且 Worker 监听局域网地址。如需新增防火墙规则，可用管理员 PowerShell 仅放行专用网络的本地子网，端口按实际配置调整。
> ```powershell
> New-NetFirewallRule -DisplayName "KeepSpace Worker" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8787 -Profile Private -RemoteAddress LocalSubnet
> ```

---

## 一键开启真实 3DGS 重建（Windows Intel 核显 + BrushEngine）| Real 3DGS Setup

Brush 均衡预设采用 80 帧、长边上限 1280 px、最多 500,000 个高斯点、`BRUSH_ITERATIONS=7000`。默认 `COLMAP_MAX_THREADS=0` 自动选择线程数，取逻辑 CPU 数减 2，并限定在 4 到 12 之间。安装版请在用户配置里写入 `RECONSTRUCTION_ENGINE=brush`，并为 `FFMPEG_PATH`、`COLMAP_PATH`、`BRUSH_PATH` 指定工具路径。下方安装脚本用于源码版。

### 方式 A：一键自动安装（推荐）
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install_engines.ps1
```
该脚本会自动：
1. 如缺失则通过 `winget` 安装 **FFmpeg**；
2. 从 GitHub Releases 自动下载解压 **COLMAP（无 CUDA CPU 版）** 到 `tools/colmap/`；
3. 自动下载解压 **ArthurBrussee/brush（Windows WebGPU 版）** 到 `tools/brush/`；
4. 自动写入 `.env` 开启 `RECONSTRUCTION_ENGINE=brush` 并执行环境自检。

### 方式 B：手动配置
1. 安装 FFmpeg（`winget install Gyan.FFmpeg`）；
2. 下载 [COLMAP no-CUDA zip](https://github.com/colmap/colmap/releases) 解压至 `tools/colmap/`；
3. 下载 [ArthurBrussee/brush Windows zip](https://github.com/ArthurBrussee/brush/releases) 解压至 `tools/brush/`；
4. 在根目录 `.env` 中设置 `RECONSTRUCTION_ENGINE=brush`（Worker 会自动探测 `tools/` 目录，也可手动指定绝对路径），运行 `powershell -ExecutionPolicy Bypass -File scripts/check_env.ps1` 确认全部 `OK` 后重启 `start.bat` 即可。

> **质量熔断保护**：若拍摄视频严重模糊（拉普拉斯清晰帧 `< 20` 帧）或画面跳变过大（COLMAP 位姿注册率 `< 60%`），引擎会在 1 分钟内自动熔断并返回明确错误码（`ERR_TOO_BLURRY` / `ERR_SFM_LOW_REGISTRATION`），避免无意义的漫长训练。

---

## 可选的 Colab GPU 训练 | gsplat

选择 `gsplat` 时，FFmpeg 和 COLMAP 仍在本机选帧、解算相机位姿和去畸变。Worker 会将选中的 JPEG、稀疏点云和相机参数传到 Colab 训练，随后下载结果并归档。原视频、音频和整个 Vault 不会随任务上传。照片可能包含可识别的私人信息，请先确认可以上传。

1. 在 Windows 安装本地 FFmpeg、COLMAP 和 WSL，在目标 WSL 发行版中安装并登录 Colab CLI，用 `colab version` 及 `colab sessions` 检查可用性。
2. 在对应版本的 `.env` 中设置 `RECONSTRUCTION_ENGINE=gsplat`、`COLAB_ENABLED=true`。可用 `COLAB_WSL_DISTRO` 指定发行版，留空使用默认发行版。重启节点后再提交任务。
3. 默认 `COLAB_GPU=A100`，总预算 `COLAB_TIMEOUT_SEC=1800` 秒，包含分配、传输和编译时间。遇到配额不足等情况可能回退到 L4 或 T4。设置 `COLAB_ENABLED=false` 可阻止新云端任务。

**云端 GPU 可能持续计费。** 请优先等待任务完成或取消任务后再退出。桌面端向自己启动的节点发送本机认证关闭请求，最多等待 15 秒后关闭进程组。活跃的云任务清理可能超过这个时限。异常退出、超时或网络中断后，请在 WSL 中执行 `colab sessions`，核对并停止遗留的会话。保留 `data/colab_leases.json` 以便 Worker 下次启动时尝试恢复清理。

## 系统架构与目录结构 | Architecture & Layout

```text
┌─────────────────────────────────────┐         HTTP LAN / Tailscale / USB
│   Android / Tablet Client (Expo)    │  5MB Resumable Chunks + SHA-256
│      apps/mobile (RN + TS)          ├───────────────────────────────────┐
│  • Guided Capture + Gyro Shake HUD  │                                   │
│  • Offline Local Vault Cache        │◄── Pull manifest + .spz + .m4a ───┤
│  • Embedded WebView 3DGS Viewer     │    Bidirectional Memory Pin Sync  │
└─────────────────┬───────────────────┘                                   ▼
                  │ postMessage (keepspace-bridge/v1)      ┌──────────────────────────────┐
                  ▼                                        │   Local Compute Node Worker  │
┌─────────────────────────────────────┐                    │  apps/worker (FastAPI + Py)  │
│     packages/viewer (Vite + TS)     │                    │  • Vault-First Scanner       │
│  • ?embed=1 Pure 3DGS WebView Mode  │◄───────────────────┤  • SQLite Volatile Job Queue │
│  • Desktop Warm Gallery Console     │  /api/* & /vault/* │  • Pluggable Engines:        │
└─────────────────────────────────────┘                    │     1) MockEngine (<2s)      │
                                                           │     2) BrushEngine (iGPU)    │
                                                           │     3) gsplat (Colab GPU)    │
                                                           └──────────────┬───────────────┘
                                                                          ▼
                                                           ┌──────────────────────────────┐
                                                           │   vault/{space_id}/ (SSOT)   │
                                                           │   manifest.json, scene.spz,  │
                                                           │   ambient.m4a, cover.jpg,    │
                                                           │   attachments/, raw/         │
                                                           └──────────────────────────────┘
```

```text
keepspace/
├── start.bat / start.sh        # 一键开箱启动入口（Windows / macOS / Linux）
├── apps/
│   ├── desktop/                # Tauri v2 桌面窗口、托盘、Worker 管理与 NSIS 安装包
│   ├── worker/                 # Python 3.11+ FastAPI 电脑端算力节点（Mock / Brush / gsplat）
│   └── mobile/                 # Expo (React Native + TS) 安卓/平板优先移动客户端
├── packages/
│   └── viewer/                 # Vite + TS + WebGL2 跨端 3DGS 查看器 + 桌面 Web 控制台
├── samples/demo_scene/         # 内置 3DGS 演示空间（离线立即可看）
├── scripts/
│   ├── stage_desktop_bundle.py # 整理独立运行时并执行隔离导入检查
│   ├── start.ps1               # Windows 一键引导与启动脚本
│   ├── install_engines.ps1     # Windows 一键下载安装 FFmpeg + COLMAP + Brush
│   ├── start_usb_dev.ps1       # USB 数据线 ADB 极速直连 + 启动 Worker
│   ├── check_env.ps1           # Windows 环境与防火墙自检脚本
│   ├── generate_demo_splat.py  # 纯 Python 生成标准 3DGS 测试模型
│   └── e2e_verify.py           # 端到端闭环自动验收脚本（AC-01 / AC-02 / AC-04）
├── docs/
│   ├── PRD.md                  # 产品需求文档（Single Source of Truth）
│   ├── CONTRACTS.md            # 跨端冻结契约（Vault / HTTP API / WebView Bridge）
│   ├── VAULT_SPEC.md           # 开放归档格式说明
│   └── AUDIT_AND_ITERATION_REPORT.md  # 真实 4K 视频全栈审计与实测报告
├── .env.example                # 环境变量模板
└── docker-compose.yml          # Linux / NAS / Docker 一键自托管入口
```

---

## 开发者手动构建与测试 | Developer Commands

### 1. 手动初始化 Worker（Windows / macOS / Linux）
```powershell
# Windows (标准 venv)
cd apps/worker
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe run.py

# 或使用 uv（注意 uv venv 默认不含 pip.exe，需用 uv pip install）
uv venv --python 3.12 .venv
uv pip install --python .venv\Scripts\python.exe -r requirements.txt
```

```bash
# macOS / Linux
cd apps/worker
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt
./.venv/bin/python run.py
```

### 2. 构建桌面查看器并同步至移动端离线包
```powershell
cd packages/viewer
npm install
npm run build
npm run build:embed
npm run sync:mobile
```

### 3. 构建 Windows 独立安装包

在 Windows x64 上准备 Node.js、Rust 及匹配的 Windows 链接工具、WebView2 和 CPython 3.12。建议使用干净的 Worker 虚拟环境，打包时会复制其中的运行包。以下命令从仓库根目录开始。

```powershell
uv venv --python 3.12 apps/worker/.venv
uv pip install --python apps/worker/.venv/Scripts/python.exe -r apps/worker/requirements.txt
npm --prefix packages/viewer ci
npm --prefix packages/viewer run build
npm --prefix apps/desktop ci
npm --prefix apps/desktop run build
```

`npm run build` 在桌面包内先运行 `npm run stage`，随后构建 NSIS。独立运行时位于 `apps/desktop/src-tauri/resources/bundle/`，已由 Git 忽略。脚本会重建该目录，清空子进程的 `PATH`，从临时目录验证 Python 导入，成功时打印 `BUNDLE_SMOKE_OK` 和未压缩体积。[Tauri 目录映射](https://v2.tauri.app/develop/resources/)会保留 Python 包层级。最终安装程序位于 `apps/desktop/src-tauri/target/release/bundle/nsis/`。

仅验证运行时和桌面端时执行以下命令。测试使用临时端口，覆盖外部节点复用、托管节点重启和认证退出。

```powershell
npm --prefix apps/desktop run stage
Set-Location apps/desktop/src-tauri
cargo test
cargo check
cargo fmt --check
```

需要仓库版快捷方式时，从根目录执行 `powershell -ExecutionPolicy Bypass -File scripts/install_desktop_shortcut.ps1 -AutoStart`。加 `-StartupOnly` 可仅修改自启，使用 `-Remove` 可移除相应项目。在仓库内直接运行 `target/release/KeepSpace.exe` 会优先使用本地虚拟环境和仓库相册。验证独立分发时，请从仓库外启动安装后的程序，清除显式的 `KEEPSPACE_ROOT`，并确认没有其他 KeepSpace 节点占用目标端口。

### 4. 启动安卓端（Expo Mobile / USB 直连）
```powershell
cd apps/mobile
npm install
npx expo start --android
```
若使用 USB 数据线直连电脑（不走 Wi-Fi 防火墙），可运行：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/start_usb_dev.ps1
```

### 5. 运行自动化回归测试
```powershell
# 后端全量严格单测（覆盖 AC-01/02/04、SPZ v3、重力对齐、事务与熔断）
apps/worker/.venv/Scripts/pytest.exe apps/worker/tests -v -W error

# 端到端闭环实测（断网分片续传 -> Mock 重建 -> 锚点与附件 -> 删 SQLite 零丢失恢复）
apps/worker/.venv/Scripts/python.exe scripts/e2e_verify.py

# 3D 查看器无头浏览器全链路验收
cd packages/viewer && npm run verify
```

---

## 出门远程访问 | Cloudflare Tunnel 与 Tailscale

先在可信网络中完成手机配对。两种方式都需要家中电脑保持联网且节点在线。保持 `REQUIRE_AUTH=true` 和 `REQUIRE_VAULT_AUTH=true`，妥善保存配对令牌和二维码。无需在路由器上直接向公网开放 8787。

### Cloudflare Tunnel

在本机托盘打开「手机配对与出门远程」，安装或选择已有的 `cloudflared`，然后启动隧道。也可以通过 `CLOUDFLARED_PATH` 指向可执行文件。手机使用远程 HTTPS 地址和配对令牌连接。隧道会将流量经 Cloudflare 转发到本机，外出使用结束后可以在本机停止隧道。

- **临时地址**适合短期使用。重新启动隧道后地址可能改变，需要更新手机中的节点地址。
- **固定地址**需要在 Cloudflare 配置命名隧道，将公开主机名指向本机服务，例如 `http://127.0.0.1:8787`。在本机配置中同时填入 `CLOUDFLARE_TUNNEL_TOKEN` 和 `REMOTE_PUBLIC_URL=https://你的域名`。仅填写公开地址不会配置命名隧道。隧道令牌只保存在主机上。
- **无人值守**可在控制台开启自动启动隧道和保持唤醒。界面设置保存在 `DATA_DIR/remote_settings.json`，优先于 `.env` 中的 `AUTO_START_TUNNEL` 和 `KEEP_AWAKE`。

### Tailscale 私有网络

出门旅游拍下酒店、老街或展馆后，无需公网服务器，只需用 **Tailscale** 把手机与家中电脑组网：
1. 在家中电脑（运行 KeepSpace Worker）和安卓手机上分别安装并登录同一个 [Tailscale](https://tailscale.com/) 账号。
2. 查看家里电脑的 Tailscale IPv4（如 `100.88.12.34`，Worker 启动横幅也会自动检测打印）或 MagicDNS 主机名。
3. 在手机 App「节点与设置」页将节点地址改为 `http://100.88.12.34:8787`（保留原 Pairing Token），点击「测试并保存连接」。
4. 旅游拍完视频后即可通过分片断点续传直传回家中电脑算力节点重建，重建完成后自动拉取几 MB `.spz` 模型到本地离线收藏。

---

## Docker 一键自托管 | Docker Self-Hosting

适用于 Linux 服务器 / NAS 用户（内置桌面 Web 控制台、FFmpeg 与演示样本；已配置 `.dockerignore` 避免打包宿主机缓存与本地 Windows 路径污染）：

```bash
docker compose up -d --build
# 查看启动日志与配对 Token / 二维码
docker compose logs -f keepspace-worker
```

服务默认监听 `http://<server-ip>:8787`，内置桌面 Web 控制台与 OpenAPI 文档（`/docs`）。

---

## 已知限制与演进路线 | Known Limitations

如实披露当前版本的客观边界（详见 [docs/PRD.md](docs/PRD.md) 第 7.3 节）：
1. **光学材质限制**：当前 3DGS 对大面积镜子、玻璃幕墙、纯白无纹理墙面及画面内持续走动的人群仍易产生浮噪（拍摄页已内置极简引导提醒）。
2. **核显算力上限**：Intel 核显适合桌面/寝室/小角落（实测 4K 实拍约 15 分钟）；超大室外建筑建议切换至带 NVIDIA 独显的远程 Worker 节点。
3. **相对尺度坐标**：一期安卓采集不强依赖 ARCore 深度 API，重建场景为 COLMAP 重力对齐归一化相对坐标，支持自由漫游与 3D 锚点，暂不支持绝对米制测距。
4. **隐私擦除**：高清晰度 3DGS 可能还原屏幕文字或快递单细节，局部高斯点擦除与跨年份时间滑块对比规划在 V2 迭代中实现。

---

## License

Apache-2.0 — Your archive lives in your own `vault/`. Optional cloud training and remote access transfer data off the device as described above.

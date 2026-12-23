# KeepSpace

> **开源、本地优先、十年后依然能打开的 3D 空间记忆相册**  
> **An open-source, local-first 3D Gaussian Splatting spatial memory album built to last a decade.**

KeepSpace 不是冷冰冰的工业 3D 建模工具，而是专为普通人打造的**时空胶囊**——留住毕业前的大学寝室、搬离前的实验室工位、或只去过一次的远方街角。手机负责轻量化拍摄与离线丝滑漫游，你的个人电脑（甚至无独显的 **Windows Intel 核显轻薄本**）或家庭服务器作为本地算力节点完成 3D 高斯泼溅（3DGS）重建，所有回忆以开放标准文件夹保存在你自己的硬盘中，零云端锁定。

---

## 核心特性 | Highlights

- **真正开箱即用（1-Click Local Launch）**：Windows 双击 `start.bat`（macOS / Linux 运行 `./start.sh`）自动初始化环境、构建桌面控制台、生成演示寝室 3DGS 并自动在浏览器打开；无需手写配置，3 分钟即刻上手。
- **Vault-First 零锁死归档（Zero Lock-In）**：每个空间记忆都是 `vault/{id}/` 下独立自包含的文件夹（`manifest.json` + 标准 `.spz`/`.ply` + `ambient.m4a` + `cover.jpg` + `attachments/` + `raw/`）。删除 SQLite 数据库并重启服务，数据 100% 自动扫描恢复。
- **不挑显卡的插件化算力引擎**：内置 `MockEngine`（秒级跑通全链路演示）与 `BrushEngine`（`FFmpeg` 拉普拉斯清晰度选帧 → `COLMAP` CPU 位姿解算 + 多子模型择优 → `ArthurBrussee/brush` WebGPU/DX12/Vulkan 训练 → 重力 Y-up 对齐 + Niantic **SPZ v3** ~4–10× 量化压缩），无需 NVIDIA CUDA，Windows 11 Intel 核显实测 ~15 分钟即可完成 4K 实拍重建并导出仅 `~5.7 MB` 的移动端模型。
- **保留原始素材，支持“未来重算”**：原始视频归档在 `raw/`，未来换更强算法或独显机器后可一键重算并自动 `.bak` 备份旧模型，完整保留你的文字与照片锚点。
- **空间记忆锚点（Memory Pins）与环境音**：在 3D 空间物体表面点击放置发光琥珀金锚点，挂载文字日记与 2D 照片；进入空间自动淡入 15–30 秒无缝循环环境音。
- **跨端共享 3D 查看器**：`packages/viewer` 一套代码同时服务**桌面 Web 控制台**与**安卓/平板 App 本地离线 WebView（单文件 `embed.html`）**，断网/飞行模式依然秒开。
- **分片断点续传与局域网/Tailscale 同步**：5 MiB 分片上传 + SHA-256 完整性校验 + 断网续传；扫码配对局域网节点，出门在外开启 Tailscale 即可把旅途空间传回家里电脑重建。

---

## 一键开箱即用（推荐，无需配置）| 1-Click Quick Start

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

> **手机局域网扫码连不上？** 若 Windows 11 处于“公用网络”，请以管理员身份运行一次 PowerShell 放行 8787 端口：
> ```powershell
> netsh advfirewall firewall add rule name="KeepSpace Worker" dir=in action=allow protocol=TCP localport=8787
> ```

---

## 一键开启真实 3DGS 重建（Windows Intel 核显 + BrushEngine）| Real 3DGS Setup

KeepSpace 默认针对 **Windows 11 + Intel 核显 + 16GB RAM** 预设了轻薄本均衡参数（`80 帧`、长边 `≤ 1280px`、`max_splats = 500,000`、`10,000` 步、`COLMAP_MAX_THREADS = 4`），无需 NVIDIA 独立显卡即可真实重建你的寝室与桌面。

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
│   ├── worker/                 # Python 3.11+ FastAPI 电脑端算力节点（Mock / Brush + SPZ v3）
│   └── mobile/                 # Expo (React Native + TS) 安卓/平板优先移动客户端
├── packages/
│   └── viewer/                 # Vite + TS + WebGL2 跨端 3DGS 查看器 + 桌面 Web 控制台
├── samples/demo_scene/         # 内置 3DGS 演示空间（离线立即可看）
├── scripts/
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

### 3. 启动安卓端（Expo Mobile / USB 直连）
```powershell
cd apps/mobile
npm install
npx expo start --android
```
若使用 USB 数据线直连电脑（不走 Wi-Fi 防火墙），可运行：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/start_usb_dev.ps1
```

### 4. 运行自动化回归测试
```powershell
# 后端全量严格单测（覆盖 AC-01/02/04、SPZ v3、重力对齐、事务与熔断）
apps/worker/.venv/Scripts/pytest.exe apps/worker/tests -v -W error

# 端到端闭环实测（断网分片续传 -> Mock 重建 -> 锚点与附件 -> 删 SQLite 零丢失恢复）
apps/worker/.venv/Scripts/python.exe scripts/e2e_verify.py

# 3D 查看器无头浏览器全链路验收
cd packages/viewer && npm run verify
```

---

## Tailscale 远程同步指南 | Remote Sync with Tailscale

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

Apache-2.0 — Code is open-source; your spatial memories stay 100% local in your own `vault/`.

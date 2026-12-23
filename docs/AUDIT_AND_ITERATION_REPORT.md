# KeepSpace 全栈深度审计与自主迭代报告（基于真实 4K 视频实测）

> **测试基准视频**：`D:\HONOR Share\Honor Share\VID_20261223_124820.mp4`  
> - 参数：Honor `ELP-AN00` 4K (`3840×2160`) 60fps H.264、`rotation=-90` 竖屏、23.47s、150.95 MB、48kHz AAC 双声道、内嵌 GPS `+34.1257, +108.8238`  
> - 运行环境：Windows 11 + Intel(R) Graphics + FFmpeg 8.1.1 + COLMAP 4.2.1 (CPU) + Brush v0.3.0 (WebGPU) + 荣耀平板 V9 柔光版 (`ROL_W10`, `arm64-v8a`)

---

## 一、首轮实测 + 全栈审计发现的 P0 / P1 核心问题与修复方案

### A. 后端与真实 3DGS 重建管线（`apps/worker/`）

| 优先级 | 问题与实测证据 | 根因 | 修复方案 |
| :---: | :--- | :--- | :--- |
| **P0** | **COLMAP 多子模型误熔断**：实测 `VID_20261223_124820.mp4` 时 COLMAP 4.2.1 实际注册了 **50/50 帧（100%，7,790 个 3D 点）**在 `sparse/1`，但系统盲取 `sparse/0`（4 帧碎片）导致误报 `ERR_SFM_LOW_REGISTRATION` | `brush_engine.py` 硬取 `model_dirs[0]`，未挑选最大注册子模型并提升至 `sparse/0` | 遍历 `sparse/*`，按 `(registered_images, points3D_count)` 选择最优子模型，删除碎片段并原子提升为 `sparse/0` |
| **P0** | **真实重建画面 180° 倒置 + 默认相机背对场景**：实测 `CAM_UP_MEAN = [0.021, -0.997, -0.078]`（`-Y` 朝天），且 3D 场景中位点在 `Z = +15.99`，而原代码硬编码 `DEFAULT_CAMERA` 朝 `-Z` 看向纯黑虚空 | COLMAP/OpenCV 使用 `+Y` 向下、`+Z` 向前的世界系，且未从 COLMAP 相机轨迹计算真实初始视角 | 新增 `app/engines/geometry.py`：解析 `images.bin` + `points3D.bin`，计算真实重力向上轴与稳健场景中心/尺度，对导出高斯做精确 SO(3) 位置/尺度/四元数旋转归一化至标准 Y-up 原点系，并从代表性相机位姿推导真实 `initial_camera` |
| **P0** | **缺少 `.spz` 压缩导致移动端 OOM/超限**：Brush 默认导出 59 属性（SH degree 3）`.ply`，50 万点达 ~118 MB，远超 PRD §7.2 `<= 18 MB` 基准与移动端内存红线 | `BrushEngine` 直接交付原始 `.ply`，未剪枝未压缩 | 新增 `app/engines/spz.py`：NumPy 向量化实现标准 Niantic **SPZ v3** 量化 gzip 编码器（与 `packages/viewer/spzLoader.ts` 逐字节对齐）+ 透明浮噪剪枝与 `max_splats` 重要性裁剪，体积压缩 **~10–15 倍**；同时 Brush 默认 `--sh-degree 0` 让核显训练提速约 2 倍 |
| **P1** | **Brush 训练日志静默 + 重算后相机/旧文件残留**：实测 `brush_app.exe` 默认不打印进度行；重算切换 `mock -> brush` 时保留旧 mock 相机导致视角错位 | 未启用进度估算/心跳与跨引擎相机更新；旧 `.ply` 切换 `.spz` 时残留 | 增加训练进度估算心跳 + `RUST_LOG=info`；重算跨引擎时同步更新 `initial_camera` 并在 `.bak` 备份后清理旧格式文件；自动从 MP4 `ffprobe` 提取内嵌 GPS 标签 |
| **P1** | **缓存与临时文件清理**：重算后浏览器可能命中旧 `cover.jpg` / `manifest.json` 缓存；过期分片目录未定期清理 | `/vault/*` 未对可变元数据设置 `Cache-Control: no-cache` | 为 `manifest.json`、`cover.jpg` 加 `no-cache`，启动时清理过期 `uploads/` 目录 |

### B. 跨端 3DGS 查看器与桌面控制台（`packages/viewer/`）

| 优先级 | 问题与代码位置 | 根因 | 修复方案 |
| :---: | :--- | :--- | :--- |
| **P0** | **相机设置时序错乱 & 无效相机保护不足** (`viewerEngine.ts:138`, `cameraRig.ts:55`) | `setPose` 在 `setSceneBounds` 之前调用；`poseIsUsable` 未校验目标点是否落入包围盒；大场景下 `minDistance` 过大无法靠近看锚点 | 加载完成后先 `setSceneBounds` 再 `setPose`；若 `initialCamera` 偏离包围盒过远则自动回退 `poseForBounds`；收紧 `minDistance` 与 `camera.near` |
| **P0** | **50 万点场景交互卡死 & 实景打锚点漏判** (`viewerEngine.ts:288`, `picking.ts:34`) | 每次停止拖拽后 `updateOcclusion()` 对每个锚点同步执行 O(N) 全量遍历；`minOpacity=0.35` 会跳过 Brush 真实场景中大量 `0.15–0.35` 半透明叠加表面 | 构建 128-splat 分块 AABB 空间索引加速光线剔除（剔除 >98% 高斯）；将 `minOpacity` 降至 `0.10`；遮挡检测改为逐帧时间片分批执行 |
| **P0** | **缺少视锥雅可比截断 & 巨型 5800px 渲染块拖垮平板帧率** (`splatShaders.ts:40-86`) | 未按 Kerbl §4 截断 `tx/ty` 至 `±1.3*tan_fov`；单点半径上限 `1024px` 导致近景浮噪铺满整屏引发 GPU 过绘 | 补齐 `tan_fov` 雅可比截断、屏幕半径上限收紧至视口 35%，并在顶点着色器提前剔除近平面后、低透明度及亚像素点 |
| **P1** | **深度排序 120 MB/s GC 抖动 & 远景浮噪毁掉深度桶精度** (`sortCore.ts`, `sorter.ts`, `sortWorker.ts`) | 每帧 `new Float32Array(N)`；`row[3]` 变化导致缩放也重排；单个远景浮噪压缩全部室内深度桶 | 使用可转移双缓冲 `Transferable` 零分配；仅旋转视角才触发重排；剔除相机背面点并输出 `visibleCount`；按稳健相机范围映射 16 位桶 |
| **P1** | **大 PLY 内存翻倍 & `HostBridge.lastRaw` 强引用泄漏 & 音频自动播放竞态** | `plyLoader.ts` 多余 `slice()`；`hostBridge.ts` 长期持有几十 MB 原始消息；`audioController.ts` 切空间后 `resume()` 回调空指针 | 零拷贝 `Float32Array` 视图；`hostBridge` 改用长度+前缀去重；音频加 `loadToken` 守卫与 `NotAllowedError` 静默处理；切换空间使用 `AbortController` 取消旧下载 |
| **P1** | **桌面控制台交互细节缺陷** (`useWorker.ts`, `ReconstructDrawer.tsx`, `uploader.ts`, `PinSheet.tsx`) | 快任务漏触发 `onJobFinished`；`iterations` 输入框按键即回弹 `1000`；`507` 磁盘满被当网络重试；切换空间闪现空白页 | 补齐新完成任务检测、失焦校验、排除 `507` 重试、增加加载态避免空白闪烁 |

### C. 安卓客户端与平板适配（`apps/mobile/`）

| 优先级 | 问题与代码位置 | 根因 | 修复方案 |
| :---: | :--- | :--- | :--- |
| **P0** | **WebView 大模型 Base64 传输 OOM 崩溃 & 无限重启循环** (`SpaceViewerScreen.tsx:249, 374`) | 单次 `postMessage` 传高达 48 MB Base64 峰值内存超 400 MB；`onRenderProcessGone` 无重试上限 | 结合后端 `.spz` 10× 压缩，将 fallback 改为 **1 MiB 分片注入流式拼装**（避免单条巨型 JSON），限制崩溃自动重挂载最多 2 次并提供手动重试按钮 |
| **P0** | **远端删除 1 个空间导致全局同步永久死锁** (`syncService.ts:95`) | `pushDirty` 未逐空间捕获 `404 ERR_NOT_FOUND`，直接抛错中断全部同步且永不清理脏标记 | 逐空间 `try/catch`，遇 `404` 自动清理对应脏队列并继续同步其他空间与拉取远端列表 |
| **P0** | **大视频上传双倍全量 Base64 + 纯 JS SHA-256 卡顿 + 原始视频永不清理泄漏** (`uploadQueue.ts`, `base64.ts`) | 上传前全量读一次算 SHA-256，上传分片又读一次且每片做正则拷贝；上传完成后未立即删 `captures/*.mp4` | 去掉 `base64.ts` 正则拷贝；合并为**单遍增量 SHA-256**（`/init` 传 `sha256: null`，逐片上传同时更新增量哈希并让出主线程）；`/complete` 成功及取消/启动时立即清理临时录像；失败重试保留 `uploadId` 与已传分片 |
| **P1** | **荣耀平板 V9 横竖屏锁定与超大卡片/弹窗溢出** (`app.json`, `SpacesScreen`, `PinBottomSheet`) | 锁死 `portrait`（用户平板横放支架上只能歪头看）；写死 2 列卡片；`PinBottomSheet` 缺少 `KeyboardAvoidingView` 且轮播图过高 | `app.json` 开放 `orientation: "default"` 与 `supportsTablet: true`；相册按宽度自适应 `2/3/4` 列；抽屉限宽 `600dp`、限制轮播高度并适配软键盘避让 |
| **P1** | **拍摄页并发双击/极短停止异常 + 拒麦锁死 + 锚点同步覆盖桌面修改** (`CaptureScreen`, `syncService`) | 无 `recordingRef` 防抖与 1s 最小停止保护；拒麦禁止进相机；`patchPins` 盲覆写远端锚点 | 加 `recordingRef`、1s 停止防抖、`AppState` 切后台自动安全停录、拒麦降级静音录、提供 `0.5x/1x` 变焦与引擎选择；推送锚点前拉取远端按 `pin.id` 合并并清理孤儿附件 |

---

## 二、自主迭代执行计划

1. **并行重构（Swarm A/B/C 隔离目录并发执行）**：
   - Track A（`apps/worker/`）：COLMAP 最优模型提升、重力 Y-up 归一化与真实相机推导、SPZ v3 量化压缩、MP4 GPS 自动提取、全套新增单元测试。
   - Track B（`packages/viewer/` → Kiro `claude-opus-5.5` `high`）：视锥截断着色器、双缓冲排序器、分块 AABB 拾取、音频/取消/内存泄漏与桌面控制台打磨。
   - Track C（`apps/mobile/` → Kiro `claude-opus-5.5` `high`）：分片 WebView 离线加载、单遍增量上传队列、404 防死锁合并同步、荣耀平板 V9 横竖屏自适应与拍摄页加固。
2. **真实视频全链路实测与视觉验收**：
   - 同步新版离线查看器至移动端 → 切换 `RECONSTRUCTION_ENGINE=brush` → 通过真实 HTTP API 分片上传 `VID_20261223_124820.mp4` 并在 Intel 核显上跑完真实重建产出 `scene.spz`。
   - 电脑端 Ego Lite 实机截图验收（多角度 3D 画面、正向水平、真实构图、交互打锚点）。
   - 重编 `arm64-v8a` Release APK → 安装到已连接的荣耀平板 V9 → 同步真实重建空间并实机截屏验收（含横/竖屏与 3D 渲染清晰度）。
   - 全量回归测试通过后交付最终报告。

---

## 三、自主迭代实测结果与最终验收汇总（Completed）

### 1. 多智能体并行交付与额外深度加固
- **Track A + Codex (`gpt-6.3-astra` High) 后端与 3DGS 管线对抗性加固 (`apps/worker/`)**：
  - 完成 COLMAP 4.x/3.x 自适应与多子模型最优提升、重力 Y-up SO(3) 归一化与真实相机推导、向量化 Niantic SPZ v3 编码（与前端 TS 解码器逐字节核验，2,048 个随机四元数最小 `|dot| = 0.9999985`）、MP4 ISO-6709 GPS 自动提取、事务化分片上传/并发锁/Windows 句柄重试/失败回滚/取消隔离、`HEAD /vault/*` 支持、以及 Brush v0.3.0 `Refine iter` 实时步进百分比与精准 ETA 倒计时解析。
  - 首轮真实视觉回看还发现并立即修复了 2 个实景画质细节：
    1. **近景室内 FOV 过宽 (`90°` → `58°`)**：原先 `_compute_initial_camera` 允许近距离室内视频放宽至 `90°` 垂直视场角产生广角畸变与暗边；收紧至自然摄影视场角上限 `58°` 并沿原始拍摄视线微退后，书架与屏幕线条笔直、主体充满画面。
    2. **外科手术级浮噪清理**：首版激进剪枝误删了光滑白墙与桌垫上的 741 个合法大扁平高斯（视觉对比立即暴露暗洞）；改用外科手术阈值（仅清理世界尺度巨型污斑 `max_s > 0.60 * r_core` 与远外围巨大浮噪），仅剔除 `448` 个真正巨型浮噪（`0.127%`），光滑墙面与桌垫 100% 完整无空洞，同时将 `scene.spz` 稳定在 `5.70 MB`。
- **Track B (`packages/viewer/` → Kiro `claude-opus-5.5` High)**：
  - Morton 曲线 128-splat AABB 空间拾取（50 万点剔除 99.4%，单次拾取 `~0.4ms`，`minOpacity=0.10`，遮挡检测每帧 2 点时间片）、Kerbl §4 `tan_fov` 雅可比截断与视口 35% 半径封顶、Transferable 零拷贝双缓冲排序器 + 背面剔除、WebView 分片流式接收器（`__ksStreamStart/Chunk/Finish/Abort`）、零拷贝 PLY/SPZ 解析与桌面控制台交互打磨。
  - 已执行 `npm run sync:mobile` 将 `615.5 KiB` 单文件离线查看器同步至 `apps/mobile/assets/viewer/embeddedViewerHtml.ts`。
- **Track C (`apps/mobile/` → Kiro `claude-opus-5.5` High)**：
  - 1 MiB 分片流式 WebView 加载回退（上限 32 MiB）+ 崩溃 2 次重挂载上限、逐空间 404 容错 + SQLite v2 `pin_changes` 冲突合并同步 + 孤儿附件清理、单遍增量 SHA-256 分片上传队列 + `captures/*.mp4` 即时清理、荣耀平板 V9 横竖屏自适应（`orientation: "default"`、`2/3/4` 列网格、`600dp` 限宽抽屉与键盘避让）、拍摄页防双击/后台自动停录/静音降级。

### 2. 真实 4K 视频端到端实测指标 (`VID_20261223_124820.mp4`)

| 指标项 | PRD 基准 | 实测结果 | 判定 |
| :--- | :--- | :--- | :---: |
| 分片上传与 SHA-256 校验 | 5 MiB 分片、完整校验 | `143.96 MiB`（29 片）一次性通过，自动识别 GPS `34.1257, 108.8238` | **PASS** |
| 清晰帧筛选 & COLMAP 注册 | 清晰帧 ≥ 20、注册率 ≥ 60% | 选取 `80` 帧，多子模型择优提升，注册率 **100%** | **PASS** |
| Intel(R) Graphics 真实训练耗时 | Balanced ≤ 20 分钟 | **`893.09 秒`（14.9 分钟）**，实时 ETA 精准倒计时至 `0s` | **PASS** |
| 导出产物与移动端体积 | SPZ ≤ 18 MB | `352,693` 有效高斯，`21.10 MB (.ply) → 5.70 MB (scene.spz)` | **PASS** |
| 桌面端 Ego Lite 渲染与交互 | 正立构图、流畅交互、3D 锚点拾取 | `450ms` 完成加载，正立无倒置、58° 自然透视、光滑墙面零破洞、锚点毫秒级拾取 | **PASS** |

### 3. 全栈回归验收门禁

| 验收项 | 命令 / 范围 | 真实结果 |
| :--- | :--- | :--- |
| 后端严格单测 | `apps/worker/.venv/Scripts/pytest.exe -v -W error apps/worker/tests` | **58/58 passed**, 0 warnings (`16.42s`) |
| 端到端闭环（AC-01/02/04） | `apps/worker/.venv/Scripts/python.exe scripts/e2e_verify.py` | **6/6 PASS**（分片断点续传、Mock 重建、锚点/附件、删 SQLite 恢复） |
| 环境工具链自检 | `powershell -ExecutionPolicy Bypass -File scripts/check_env.ps1` | **5/5 OK**（Python, Node.js, FFmpeg, COLMAP 4.2.1, Brush v0.3.0） |
| 查看器类型/构建/无头验收 | `packages/viewer`: `tsc`, `build`, `build:embed`, `npm run verify` | **0 errors**, `embed.html 616.10 kB`, **21/21 headless checks passed** |
| 移动端检查与原生构建 | `apps/mobile`: `tsc`, `expo-doctor`, `assembleRelease` (`arm64-v8a`) | **0 errors**, **18/18 checks passed**, `app-release.apk` (`86.17 MB`, `GRADLE_EXIT=0`) |

> **平板安装说明**：新版 v1.1 `arm64-v8a` Release APK 已编译完成并位于 `apps/mobile/android/app/build/outputs/apk/release/app-release.apk`。由于休息期间平板锁屏，MagicOS 安全机制拒绝无人值守 USB 覆盖安装（`INSTALL_FAILED_ABORTED: User rejected permissions`），已保持系统安全机制不被绕过；您亮屏解锁后执行一行 `adb install -r` 即可覆盖升级，且电脑端 Worker (`http://127.0.0.1:8787`) 与 USB 端口转发 (`tcp:8787`) 均已持续保持在线。

# KeepSpace 手机备份与换机恢复

手机备份扩展名为 `.ksbackup`。安卓安装版可以直接保存和恢复。新手机不需要配对旧电脑，也不需要登录账号。旧版本或 Expo Go 如果没有显示可用的备份按钮，请先在原设备上确认有兼容的安装包，保留现有应用和数据。

## 换机

1. 在旧手机打开相册，确认重要原片能播放，想保留的空间在飞行模式下也能打开。若空间只显示封面或有照片未下载，先连接原设备补齐。
2. 打开「设置 → 备份与恢复 → 导出备份」，在系统文件选择器中选择新文件。建议使用本机文件夹或有足够空间的外部存储。写入后会重新打开文件并验证内容。避免在备份过程中删除原片、更换模型或连续编辑。
3. 核对导出摘要。出现缺失或跳过项时，保留原手机，补齐后用新文件名再备份。将已验证的文件复制到另一台设备或独立存储。务必保存一份不随卸载或换机丢失的副本。
4. 在新手机选择「设置 → 备份与恢复 → 从备份恢复」。选择刚才的文件，并留出媒体总大小、清单和临时目录所需的空间。系统完成校验后才会发布本机副本。
5. 对比两边的原片、模型、锚点、草稿和照片数量。断网重开，试播重要原片，打开几个空间确认视角、声音和照片。核对完成前保留旧手机和独立备份。

恢复每次都会创建新条目。**同一个文件手动恢复两次会产生两套副本。** 已提交但中断的恢复会在重启时按原编号继续。若出现「继续恢复」，先检查容量并完成上一次操作。不要清除应用数据。

备份文件**未加密**。其中可能有精确位置、人物照片、视频里的声音和原文件自带的元数据。将它作为私密资料保管。系统文件选择器可能包含网盘，选择该位置后文件由该服务处理。

## 备份包含什么

| 内容 | 行为 |
| --- | --- |
| 本机原片 | 复制可读的 MP4 和 MOV，包括尚未上传的素材。不会修改原视频或移除内嵌元数据。|
| 空间 | 保存标题、拍摄时间、位置、默认相机、生成信息、锚点、待处理草稿及需要重新定位的标记。|
| 媒体 | 复制本机当前版本的模型、封面、环境音，以及锚点和草稿引用的本机照片。相同空间内重复引用同一张照片只保存一次。|
| 缺少的资源 | 仍可保留空间清单、文字和草稿。没有下载的模型、照片及声音不会凭空恢复。摘要列出缺少项。|
| 设备关系 | 为原片和空间分配新编号，重新建立可以确认的原片关联。原片只保存在本机，恢复不会自动上传或发起重建。|
| 电脑资料 | 不包含手机没有保存的母版、历史版本、电脑上的待恢复原片和外部素材。完整电脑资料请另行[备份 Vault](VAULT_SPEC.md)。|
| 运行状态 | 不复制配对信息、上传进度、训练任务、同步回执、数据库或已删除的文件。离线编辑按当前可见的本机内容保存。|

「分享 ZIP」适合发送一个空间的副本，不含手机原片。「导出备份」用于保全本机资料和换机。两者不能互相替换。若手机只下载了精简模型，手机备份也只有该模型的精度。

## 离线验证与取回文件

仓库提供独立的 [Python 读取器](../scripts/read_phone_backup.py)。它只用 Python 3.11 及以上版本的标准库，不加载 Worker 或应用配置。默认只读。以下命令从仓库根目录执行，文件名可换为实际路径。

```sh
python -X utf8 scripts/read_phone_backup.py "KeepSpace-1234567890000.ksbackup"
python -X utf8 scripts/read_phone_backup.py "KeepSpace-1234567890000.ksbackup" --json
python -X utf8 scripts/read_phone_backup.py "KeepSpace-1234567890000.ksbackup" --extract "KeepSpace-recovered"
```

`--extract` 的父目录须已存在，目标目录须尚不存在。程序在同一磁盘的临时目录中逐块写入并校验。整包校验通过后才将目录改成目标名，已有目录不会被合并或替换。退出码 0 表示容器和文件校验通过，1 表示读取或写入失败。缺少未下载的资源不影响容器校验，应同时核对摘要。

还原出的 `catalog.json` 保留备份原始清单。按 `captures[].id` 查找原片，按 `spaces[].id` 查找空间。例如以下布局中的 `s0` 通过 `local_capture_id: "c0"` 对应 `captures/c0.mp4`。

```text
KeepSpace-recovered/
  catalog.json
  captures/
    c0.mp4
  vault/
    s0/
      manifest.json
      scene.splat
      ambient.m4a
      cover.jpg
      attachments/
        p0.jpg
```

原片和照片可用常规播放器或图片应用查看。模型保留原有的 PLY、SPZ 或 SPLAT 字节。空间清单是手机备份格式，可能包含本地草稿和手机引擎信息。恢复到 KeepSpace 时使用原始 `.ksbackup` 文件。不要直接把解包目录合并到正在使用的电脑相册中。

## KSBACKUP v1 二进制布局

所有整数字段都用**大端序**，长度单位为字节。文件不压缩。以下偏移量从 0 开始，`M` 是清单的 UTF-8 字节长度，`N` 是媒体文件数，`T` 是所有媒体负载的总字节数。

| 偏移 | 长度 | 内容 |
| --- | ---: | --- |
| 0 | 8 | ASCII 常量 `KSBACKUP`，末尾没有空字符 |
| 8 | 4 | 版本号 1 |
| 12 | 4 | `M`，范围 1 至 8 MiB |
| 16 | 4 | `N`，范围 0 至 16,384 |
| 20 | 8 | `T`，范围 0 至 128 GiB |
| 28 | `M` | UTF-8 JSON 清单，没有长度前缀以外的分隔符 |
| `28 + M` | `40 × N + T` | 按 `files` 数组顺序排列的媒体记录 |
| `28 + M + 40 × N + T` | 32 | 前面所有字节的 SHA-256 原始摘要，摘要之后立即到达 EOF |

每条媒体记录依次包含 8 字节大端长度 `L`、`L` 字节的原文件内容和 32 字节的 SHA-256 原始摘要。该条摘要只对本条文件内容计算。单文件大小为 1 字节至 16 GiB。所有 `L` 之和必须等于 `T`。总文件长度必须等于 `60 + M + 40 × N + T`。整包摘要覆盖头部、清单、每条长度、每条负载及每条文件摘要，排除最后的 32 字节。摘要用于检测损坏，不能证明文件来源。仅恢复来自可信来源的备份。

### 清单字段

| 字段 | 约定 |
| --- | --- |
| `createdAt` | 导出开始时的 ISO 8601 时间 |
| `skippedSpaces`、`skippedTakes`、`missingLinks` | 分别统计跳过的空间、原片和无法恢复的关联 |
| `captures` | 原片数组。编号按照数组顺序为 `c0`、`c1` 等。每条保留 `id`、`ext`、`title`、`capturedAt`、`durationSec`、`location`、`extractAudio`、`preset`、`engine` 和 `includeEmbeddedLocation`。扩展名为 `mp4` 或 `mov`，不含句点。|
| `spaces` | 空间数组。编号按照数组顺序为 `s0`、`s1` 等。保存 `schema_version: "1.0"`、`id`、`revision`、`title`、`captured_at`、`location`、`assets`、`model_sha256`、`coordinate_frame_id`、`initial_camera`、`reconstruction`、`publication`、`pins`、`unplaced_pins`。按需附带 `pending_pins` 和 `local_capture_id`。|
| `files` | 字符串数组，恰好 `N` 项且无重复。索引对应相同位置的二进制记录。记录本身不含文件名。|

清单使用以下文件名。读取时应从原片编号和空间引用构造允许的名称集合，不应将任意字符串拼接到输出目录。

- 原片路径为 `captures/c0.mp4` 或 `captures/c0.mov` 等，每个原片条目恰有一条二进制记录。
- 模型路径为 `vault/s0/scene.splat`、`scene.spz` 或 `scene.ply`。如存在 `model_sha256`，它是实际本机模型的小写十六进制摘要。读取到模型记录时应一并核对。
- 封面使用 `cover`，照片使用 `attachments/p0` 等名称。允许的扩展名为 `.jpg`、`.jpeg`、`.png`、`.webp`。环境音使用 `ambient`，扩展名为 `.m4a`、`.mp3`、`.wav`、`.aac`、`.ogg` 或 `.opus`。它们均相对于所在空间目录。
- `assets.raw_video` 恒为 `null`。通过 `local_capture_id` 关联原片。找不到唯一且已确认的来源时，不凭标题猜测。
- 每个空间至多 100 个活动锚点，每个锚点至多 5 张照片。`pending_pins` 单独保存超额草稿。`unplaced_pins` 记录旧坐标系标记，当前坐标系重命名为 `frame_0`。
- 为保留离线笔记，缺少本地资源时允许空间清单引用不在 `files` 中的媒体。没有任何已下载媒体但有笔记的备份允许 `N = T = 0`。

### 恢复顺序与验证范围

安卓先将媒体流写入应用私有暂存区，逐条验证摘要并校验整包，再根据清单创建全新的目标编号。原片使用新的 UUID，空间使用 `local~` 后接去掉连字符的 UUID。准备完目录和清单后写入恢复回执，逐个发布原片与空间目录，最后补齐 SQLite 记录并移除回执。发布前可以取消。写入回执后，重启会继续未完成的发布并保留已有编号。

校验通过说明备份中已有字节完整，不能证明视频一定能解码，也不能补回原手机上缺失的文件。请在换机时实际打开关键内容。

格式由 [Android 编解码器](../apps/mobile/modules/keepspace-native/android/src/main/java/app/keepspace/nativecore/BackupArchive.kt) 和[清单投影与恢复逻辑](../apps/mobile/src/services/phoneBackup.ts) 实现。独立验证命令如下。

```sh
node --test apps/mobile/tests/backup.cjs
python -B -X utf8 apps/mobile/modules/keepspace-native/tests/test_read_phone_backup.py -v
```

[原生流式测试](../apps/mobile/modules/keepspace-native/tests/BackupReview.kt) 可在 JDK 17 和 Kotlin 1.9 环境下独立运行，无需启动 Android 或真实相册。从仓库根目录执行，先确保 `tmp/backup-finish` 目录存在。

```sh
kotlinc apps/mobile/modules/keepspace-native/android/src/main/java/app/keepspace/nativecore/BackupArchive.kt apps/mobile/modules/keepspace-native/android/src/main/java/app/keepspace/nativecore/BackupStorage.kt apps/mobile/modules/keepspace-native/tests/BackupReview.kt -jvm-target 17 -include-runtime -d tmp/backup-finish/backup-test.jar
java -Xmx32m -jar tmp/backup-finish/backup-test.jar tmp/backup-finish
```

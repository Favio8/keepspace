package app.keepspace.nativecore

import android.content.Context
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.system.Os
import android.system.OsConstants
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

private val SPACE = Regex("local~device_[0-9a-f]{24}")
private val TAKE = Regex("[a-zA-Z0-9_-]{1,128}")
private val VIDEO = Regex("[a-zA-Z0-9_-]+\\.(mp4|mov)", RegexOption.IGNORE_CASE)
private val OUTPUTS = setOf("manifest.json", "cover.jpg", "scene.splat", "ambient.m4a")

/** Only the app's private, already saved originals can be used for reconstruction. */
private fun original(context: Context, uri: String): File {
  val parsed = Uri.parse(uri)
  val path = File(requireNotNull(parsed.path)).canonicalFile
  require(parsed.scheme == "file" && path.parentFile == File(context.filesDir, "captures").canonicalFile &&
    VIDEO.matches(path.name) && path.isFile && path.length() > 0) { "请先将原片保存到手机" }
  return path
}

private fun fsyncDir(folder: File) {
  val fd = Os.open(folder.absolutePath, OsConstants.O_RDONLY, 0)
  try { Os.fsync(fd) } finally { Os.close(fd) }
}

// Only remove known outputs of a private, unpublished job. Never traverse a user directory.
private fun discardStage(stage: File) {
  if (!stage.isDirectory || stage.canonicalFile != stage.absoluteFile) return
  val files = stage.listFiles() ?: return
  if (files.any { it.name !in OUTPUTS || !it.isFile || it.canonicalFile != it.absoluteFile }) return
  files.forEach { it.delete() }
  stage.delete()
}

private fun manifest(request: JSONObject, result: Map<String, Any>): JSONObject {
  val id = request.getString("spaceId")
  val stamp = request.getString("createdAt")
  val version = id.substringAfter("~")
  val selected = (result.getValue("selected") as Number).toInt()
  val used = (result.getValue("registered") as Number).toInt()
  val ratio = used.toDouble() / selected
  val location = request.optJSONObject("location")
  val pose = JSONObject().put("fov", result.getValue("fov"))
  for (field in listOf("position", "target", "up"))
    pose.put(field, JSONArray(result.getValue(field) as List<*>))
  return JSONObject()
    .put("schema_version", "1.0").put("id", id).put("revision", 0)
    .put("title", request.getString("title")).put("captured_at", request.getString("capturedAt"))
    .put("location", location ?: JSONObject.NULL).put("local_capture_id", request.getString("takeId"))
    .put("initial_camera", pose).put("model_version", version).put("coordinate_frame_id", version)
    .put("model_sha256", result.getValue("hash")).put("publication", "final")
    .put("pins", JSONArray()).put("unplaced_pins", JSONObject())
    .put("assets", JSONObject().put("splat", "scene.splat").put("cover", "cover.jpg")
      .put("raw_video", JSONObject.NULL)
      .put("ambient_audio", if (result.getValue("hasAudio") == true) "ambient.m4a" else JSONObject.NULL))
    .put("reconstruction", JSONObject()
      .put("engine", "device").put("preset", result.getValue("preset"))
      .put("frames_used", used).put("registration_ratio", ratio).put("partial", ratio < 0.8)
      .put("splat_count", result.getValue("count")).put("psnr", result.getValue("psnr"))
      .put("duration_sec", result.getValue("elapsedSec")).put("created_at", stamp))
}

class ReconstructionModule : Module() {
  private class Work(val id: String, val cancel: AtomicBoolean = AtomicBoolean(false))
  private val worker = Executors.newSingleThreadExecutor()
  private val thumbs = Executors.newSingleThreadExecutor()
  private val active = AtomicReference<Work?>(null)
  private val context: Context get() = requireNotNull(appContext.reactContext).applicationContext

  override fun definition() = ModuleDefinition {
    Name("KeepSpaceReconstruction")
    Events("onDeviceProgress")

    Function("lowMemory") { isLowRam(context) }
    Function("canAutoGenerate") {
      val power = context.getSystemService(PowerManager::class.java)
      val battery = context.getSystemService(BatteryManager::class.java)
      val charge = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
      !power.isPowerSaveMode && (battery.isCharging || charge in 25..100) &&
        (Build.VERSION.SDK_INT < 29 || power.currentThermalStatus < PowerManager.THERMAL_STATUS_MODERATE)
    }
    Function("cancel") { spaceId: String ->
      active.get()?.takeIf { it.id == spaceId }?.cancel?.set(true)
    }

    AsyncFunction("thumbnail") { uri: String, promise: Promise ->
      val ctx = context
      thumbs.execute {
        try {
          val source = original(ctx, uri)
          val cache = File(ctx.cacheDir, "take-previews")
          cache.mkdirs()
          val target = File(cache, source.name + "-" + source.lastModified() + ".jpg")
          if (target.length() == 0L) {
            val reader = MediaMetadataRetriever()
            try {
              reader.setDataSource(source.absolutePath)
              val duration = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0
              val frame = videoFrame(reader, minOf(duration * 300, 1_500_000L), 360)
              if (frame != null) {
                val temp = File.createTempFile("preview", ".jpg", cache)
                try { saveCover(frame, temp); temp.renameTo(target) }
                finally { frame.recycle(); temp.delete() }
              }
            } finally { reader.release() }
          }
          promise.resolve(if (target.length() > 0) Uri.fromFile(target).toString() else null)
        } catch (_: Exception) {
          promise.resolve(null)
        } catch (_: OutOfMemoryError) {
          promise.resolve(null)
        }
      }
    }

    AsyncFunction("recover") { id: String ->
      require(SPACE.matches(id))
      if (active.get()?.id != id) discardStage(File(context.filesDir, "vault/.render-" + id))
    }

    AsyncFunction("generate") { serialized: String, promise: Promise ->
      val ctx = context
      val request = JSONObject(serialized)
      val id = request.getString("spaceId")
      require(SPACE.matches(id) && TAKE.matches(request.getString("takeId")))
      val work = Work(id)
      if (!active.compareAndSet(null, work)) {
        promise.reject("ERR_BUSY", "已有一段视频正在生成", null)
        return@AsyncFunction
      }
      worker.execute {
        val vault = File(ctx.filesDir, "vault")
        val stage = File(vault, ".render-" + id)
        val target = File(vault, id)
        var ownsStage = false
        var published = false
        try {
          val source = original(ctx, request.getString("uri"))
          require(source.length() == request.getLong("bytes")) { "原片内容已改变，请重新导入" }
          check(vault.isDirectory || vault.mkdirs()) { "无法打开本机相册" }
          check(vault.usableSpace >= 64L * 1024 * 1024) { "请先释放至少 64 MB 存储空间" }
          check(!target.exists() && stage.mkdir()) { "无法准备本机空间，请重试" }
          ownsStage = true
          val scene = NativeScene(ctx, work.cancel) { label, fraction ->
            sendEvent("onDeviceProgress", mapOf("spaceId" to id, "label" to label, "progress" to fraction))
          }
          val result = scene.run(source, stage, request.getString("preset"), request.optBoolean("extractAudio"))
          val content = manifest(request, result).toString(2)
          FileOutputStream(File(stage, "manifest.json")).use {
            it.write(content.toByteArray(Charsets.UTF_8))
            it.fd.sync()
          }
          fsyncDir(stage)
          if (work.cancel.get()) throw CancellationException()
          check(!target.exists() && stage.renameTo(target)) { "无法保存空间，请检查剩余存储" }
          published = true
          runCatching { fsyncDir(vault) }
          promise.resolve(result)
        } catch (e: CancellationException) {
          promise.reject("ERR_CANCELLED", "已停止生成，原片已保留", e)
        } catch (e: OutOfMemoryError) {
          promise.reject("ERR_MEMORY", "内存不足，请关闭其他应用，选择快速模式重试", e)
        } catch (e: LinkageError) {
          promise.reject("ERR_NATIVE", "当前安装包缺少本机生成组件，请更新应用", e)
        } catch (e: Exception) {
          val reason = if (e is IOException) "视频读取或写入失败，请检查文件和剩余存储" else
            e.message?.takeIf { text -> text.any { it.code in 0x4e00..0x9fff } } ?: "无法处理这段视频，请使用清晰、缓慢移动的普通视频"
          promise.reject("ERR_DEVICE_RENDER", reason, e)
        } finally {
          if (!published && ownsStage) runCatching { discardStage(stage) }
          active.compareAndSet(work, null)
        }
      }
    }

    OnDestroy {
      active.get()?.cancel?.set(true)
      worker.shutdown()
      thumbs.shutdown()
    }
  }
}

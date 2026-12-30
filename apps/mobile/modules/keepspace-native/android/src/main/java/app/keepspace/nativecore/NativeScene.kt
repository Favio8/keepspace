package app.keepspace.nativecore

import android.app.ActivityManager
import android.content.Context
import android.graphics.Bitmap
import android.media.MediaExtractor
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.media.MediaMuxer
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min
import kotlin.math.roundToInt

internal data class Budget(val frames: Int, val edge: Int, val points: Int, val steps: Int)
internal fun isLowRam(context: Context): Boolean {
  val manager = context.getSystemService(ActivityManager::class.java)
  val memory = ActivityManager.MemoryInfo().also(manager::getMemoryInfo)
  return manager.isLowRamDevice || memory.totalMem <= 2L * 1024 * 1024 * 1024
}

internal fun budget(context: Context, preset: String): Budget {
  val manager = context.getSystemService(ActivityManager::class.java)
  val memory = ActivityManager.MemoryInfo().also(manager::getMemoryInfo)
  check(!memory.lowMemory && memory.availMem > 256L * 1024 * 1024) { "运行内存不足，请先关闭其他应用" }
  val power = context.getSystemService(PowerManager::class.java)
  val moderate = Build.VERSION.SDK_INT >= 29 && power.currentThermalStatus >= PowerManager.THERMAL_STATUS_MODERATE
  return when {
    isLowRam(context) || moderate || power.isPowerSaveMode || memory.availMem < 512L * 1024 * 1024 ->
      Budget(26, 480, 6000, 64)
    preset == "fast" -> Budget(32, 576, 6000, 64)
    preset == "high" && memory.availMem >= 900L * 1024 * 1024 -> Budget(56, 720, 24000, 160)
    else -> Budget(44, 640, 12000, 96)
  }
}

// MediaMetadataRetriever rotates video frames according to the container track.
// Always work from the bitmap's actual shape and avoid retaining full-resolution frames.
internal fun videoFrame(reader: MediaMetadataRetriever, timeUs: Long, edge: Int): Bitmap? {
  val raw = if (Build.VERSION.SDK_INT >= 27) {
    reader.getScaledFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST, edge, edge)
  } else reader.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST)
  if (raw == null) return null
  val scale = min(1.0, edge.toDouble() / maxOf(raw.width, raw.height))
  val resized = if (scale < 1) Bitmap.createScaledBitmap(
    raw, maxOf(1, (raw.width * scale).roundToInt()), maxOf(1, (raw.height * scale).roundToInt()), true
  ) else raw
  if (resized !== raw) raw.recycle()
  if (resized.config == Bitmap.Config.ARGB_8888) return resized
  return try { resized.copy(Bitmap.Config.ARGB_8888, false) } finally { resized.recycle() }
}

internal fun saveCover(bitmap: Bitmap, target: File) {
  FileOutputStream(target).use {
    check(bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it)) { "封面生成失败，请检查存储空间" }
    it.fd.sync()
  }
}

/** Extract an AAC-only excerpt. Never link the user's full video into a shareable space. */
private fun ambient(source: File, target: File, cancelled: AtomicBoolean): Boolean {
  val extractor = MediaExtractor()
  var finished = false
  try {
    extractor.setDataSource(source.absolutePath)
    val track = (0 until extractor.trackCount).firstOrNull {
      extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME) == MediaFormat.MIMETYPE_AUDIO_AAC
    } ?: return false
    val format = extractor.getTrackFormat(track)
    extractor.selectTrack(track)
    val muxer = MediaMuxer(target.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
    try {
      val dest = muxer.addTrack(format)
      val packet = ByteBuffer.allocateDirect(256 * 1024)
      val info = MediaCodec.BufferInfo()
      muxer.start()
      val excerpt = AudioExcerpt()
      while (extractor.sampleTrackIndex == track) {
        if (cancelled.get() || Thread.currentThread().isInterrupted) throw CancellationException()
        val sourcePts = extractor.sampleTime
        if (excerpt.finished(sourcePts)) break
        val pts = excerpt.accept(sourcePts)
        if (pts != null) {
          packet.clear()
          val bytes = extractor.readSampleData(packet, 0)
          if (bytes !in 1..packet.capacity()) return false
          packet.position(0)
          packet.limit(bytes)
          val sync = extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0
          info.set(0, bytes, pts, if (sync) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
          muxer.writeSampleData(dest, packet, info)
        }
        if (!extractor.advance()) break
      }
      if (!excerpt.hasDuration) return false
      muxer.stop()
    } finally { muxer.release() }
    if (target.length() > 0) {
      FileOutputStream(target, true).use { it.fd.sync() }
      finished = true
    }
  } catch (cancel: CancellationException) {
    throw cancel
  } catch (_: Exception) {
    // Non-AAC / damaged audio is optional. The original is always separate.
    finished = false
  } finally {
    try { extractor.release() } catch (_: Exception) { /* The muxer already closed its output. */ }
    if (!finished) target.delete()
  }
  return finished
}

/** One instance per reconstruction. JNI retains no references into the VM after fit returns. */
internal class NativeScene(
  private val context: Context,
  private val cancelled: AtomicBoolean,
  private val onProgress: (String, Double) -> Unit,
) {
  private external fun create(): Long
  private external fun destroy(handle: Long)
  private external fun clearViews(handle: Long)
  private external fun convertYuv(bitmap: Bitmap, y: ByteBuffer, u: ByteBuffer, v: ByteBuffer, layout: IntArray): Boolean
  private external fun offer(handle: Long, bitmap: Bitmap, slot: Int, timeUs: Long): Double
  private external fun fit(handle: Long, cap: Int, steps: Int): DoubleArray
  private external fun model(handle: Long): ByteArray

  private val power = context.getSystemService(PowerManager::class.java)
  private val battery = context.getSystemService(BatteryManager::class.java)
  private val started = SystemClock.elapsedRealtime()
  private var lastReport = -1L
  private var lastStage = -1

  // Called synchronously from C++ on this same background thread.
  fun advance(stage: Int, fraction: Double) {
    if (cancelled.get() || Thread.currentThread().isInterrupted) throw CancellationException()
    val now = SystemClock.elapsedRealtime()
    if (stage == lastStage && now - lastReport < 220 && fraction < 1.0) return
    lastStage = stage
    lastReport = now
    check(now - started < 15L * 60 * 1000) { "这段视频在本机处理时间过长，请缩短视频或改用快速模式" }
    if (Build.VERSION.SDK_INT >= 29) {
      check(power.currentThermalStatus < PowerManager.THERMAL_STATUS_SEVERE) { "手机温度较高，待降温后可从原片重试" }
    }
    val capacity = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
    check(battery.isCharging || capacity !in 1..9) { "剩余电量偏低，请接上电源后继续" }
    when (stage) {
      0 -> onProgress("筛选清晰视角", fraction * 0.27)
      1 -> onProgress("还原相机轨迹", 0.27 + fraction * 0.25)
      2 -> onProgress("优化空间细节", 0.52 + fraction * 0.43)
      else -> onProgress("保存本机空间", 0.95 + fraction * 0.04)
    }
  }

  private fun extract(handle: Long, source: File, folder: File, budget: Budget) {
    val reader = MediaMetadataRetriever()
    try {
      reader.setDataSource(source.absolutePath)
      val ms = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
      check(ms in 1_000L..180_000L) { "请选择时长 1 秒到 3 分钟的完整视频" }
      val width = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
      val height = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
      check(width > 0 && height > 0 && width.toLong() * height <=
        (if (Build.VERSION.SDK_INT >= 27) 36_000_000 else 8_900_000)) { "此设备无法处理该分辨率，请尝试 1080p 视频" }
      val rotation = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
      val n = 2 * min(budget.frames, maxOf(12, (ms / 85).toInt()))
      val schedule = ViewSchedule(ms * 1_000L, n)
      var bestScore = 0.0
      fun select(frame: Bitmap, slot: Int, timeUs: Long) {
        val score = offer(handle, frame, slot, timeUs)
        if (score > bestScore) {
          saveCover(frame, File(folder, "cover.jpg"))
          bestScore = score
        }
      }
      val decoded = VideoDecoder(source, schedule, budget.edge, rotation,
        { advance(0, it) }, ::convertYuv, ::select).decode()
      if (!decoded) {
        // Never mix decoder conventions or partial results. Progress remains
        // monotone if a vendor decoder fails after processing some frames.
        advance(0, schedule.progress)
        clearViews(handle)
        bestScore = 0.0
        for (i in 0 until n) {
          advance(0, schedule.progress + (1 - schedule.progress) * i / n)
          val timeUs = schedule.target(i)
          val frame = videoFrame(reader, timeUs, budget.edge) ?: continue
          try { select(frame, i / 2, timeUs) } finally { frame.recycle() }
        }
      }
      advance(0, 1.0)
      check(bestScore > 0) { "画面太暗或缺少纹理，请在光线充足时靠近有细节的主体" }
    } finally { reader.release() }
  }

  fun run(source: File, folder: File, preset: String, audio: Boolean): Map<String, Any> {
    val limits = budget(context, preset)
    advance(0, 0.0)
    System.loadLibrary("keepspace_native")
    val handle = create()
    try {
      extract(handle, source, folder, limits)
      val values = fit(handle, limits.points, limits.steps)
      check(values.size == 16 && values.all { it.isFinite() }) { "本机模型校验失败" }
      advance(3, 0.0)
      val bytes = model(handle)
      val modelFile = File(folder, "scene.splat")
      FileOutputStream(modelFile).use { stream -> stream.write(bytes); stream.fd.sync() }
      val digest = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 255) }
      val hasAudio = audio && ambient(source, File(folder, "ambient.m4a"), cancelled)
      advance(3, 1.0)
      return mapOf(
        "position" to values.slice(0..2), "target" to values.slice(3..5), "up" to values.slice(6..8),
        "fov" to values[9].coerceIn(20.0, 120.0), "psnr" to values[10], "bestStep" to values[11].toInt(),
        "registered" to values[12].toInt(), "selected" to values[13].toInt(), "errorPx" to values[14],
        "sparse" to values[15].toInt(), "count" to bytes.size / 32, "hash" to digest,
        "hasAudio" to hasAudio, "elapsedSec" to (SystemClock.elapsedRealtime() - started) / 1000.0,
        "preset" to when (limits.points) { 6000 -> "fast"; 24000 -> "high"; else -> "balanced" },
      )
    } finally {
      destroy(handle)
    }
  }
}

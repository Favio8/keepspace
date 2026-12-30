package app.keepspace.nativecore

import android.graphics.Bitmap
import android.graphics.ImageFormat
import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.SystemClock
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.CancellationException
import kotlin.math.roundToInt

private class UnsupportedVideo : Exception()

// Wrap only Android's extractor/codec API. The caller's progress, thermal,
// allocation, storage and cancellation errors must leave the pipeline directly.
private inline fun <T> codecCall(action: () -> T): T = try {
  action()
} catch (cancel: CancellationException) {
  throw cancel
} catch (_: Exception) {
  throw UnsupportedVideo()
}

private inline fun cleanup(action: () -> Unit) {
  try { action() } catch (_: Exception) { /* A broken decoder may already have released the buffer. */ }
}

private fun MediaFormat.int(key: String, default: Int = 0) =
  if (containsKey(key)) getInteger(key) else default

private fun MediaFormat.isSdr(): Boolean = when (int(MediaFormat.KEY_COLOR_TRANSFER)) {
  0, MediaFormat.COLOR_TRANSFER_SDR_VIDEO -> int(MediaFormat.KEY_COLOR_STANDARD) in listOf(
    0, MediaFormat.COLOR_STANDARD_BT601_NTSC, MediaFormat.COLOR_STANDARD_BT601_PAL, MediaFormat.COLOR_STANDARD_BT709
  )
  else -> false
}

/** Decode a take once in presentation order. Only the chosen output frames
 * leave the codec. A single reusable, upright, scaled bitmap is shared with
 * the synchronous consumer; neither decoder planes nor that bitmap escape. */
internal class VideoDecoder(
  private val source: File,
  private val schedule: ViewSchedule,
  private val edge: Int,
  private val rotationHint: Int,
  private val progress: (Double) -> Unit,
  private val convert: (Bitmap, ByteBuffer, ByteBuffer, ByteBuffer, IntArray) -> Boolean,
  private val consume: (Bitmap, Int, Long) -> Unit,
) {
  private var bitmap: Bitmap? = null

  fun decode(): Boolean {
    val extractor = codecCall { MediaExtractor() }
    try {
      val track = codecCall {
        extractor.setDataSource(source.absolutePath)
        (0 until extractor.trackCount).firstOrNull {
          extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true
        }
      } ?: return false
      val format = codecCall { extractor.selectTrack(track); extractor.getTrackFormat(track) }
      val mime = codecCall { format.getString(MediaFormat.KEY_MIME) } ?: return false
      val limit = codecCall { sequentialLimit(format.int(MediaFormat.KEY_WIDTH), format.int(MediaFormat.KEY_HEIGHT), schedule.count) }
      if (limit == 0 || !codecCall { format.isSdr() }) return false
      val rotation = codecCall { format.int(MediaFormat.KEY_ROTATION, rotationHint) }
      if (rotation !in listOf(0, 90, 180, 270)) return false
      val fps = codecCall {
        try { format.int(MediaFormat.KEY_FRAME_RATE, 30).toDouble() }
        catch (_: ClassCastException) { format.getFloat(MediaFormat.KEY_FRAME_RATE).toDouble() }
      }
      if (!fps.isFinite() || fps * schedule.durationUs > limit * 1_000_000L) return false
      val decoder = codecCall { MediaCodec.createDecoderByType(mime) }
      try {
        codecCall {
          // ByteBuffer output keeps the coded orientation. The native converter
          // applies the container rotation exactly once, after resampling.
          format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
          decoder.configure(format, null, null, 0)
          decoder.start()
        }
        return pump(extractor, decoder, format, rotation, limit)
      } finally {
        cleanup { decoder.stop() }
        cleanup { decoder.release() }
      }
    } catch (_: UnsupportedVideo) {
      return false
    } finally {
      cleanup { extractor.release() }
      bitmap?.recycle()
      bitmap = null
    }
  }

  private fun pump(
    extractor: MediaExtractor, decoder: MediaCodec, input: MediaFormat, rotation: Int, limit: Int,
  ): Boolean {
    val info = MediaCodec.BufferInfo()
    var output = input
    var queued = 0
    var inputEnded = false
    var selected = 0
    var startUs: Long? = null
    var lastOutputMs = SystemClock.elapsedRealtime()
    val startedMs = lastOutputMs
    while (!schedule.complete) {
      progress(schedule.progress)
      val now = SystemClock.elapsedRealtime()
      if (now - lastOutputMs > 5_000 || now - startedMs > 120_000) return false
      var fed = false
      if (!inputEnded) {
        val index = codecCall { decoder.dequeueInputBuffer(0) }
        if (index >= 0) {
          codecCall {
            val buffer = decoder.getInputBuffer(index) ?: throw UnsupportedVideo()
            buffer.clear()
            val length = if (extractor.sampleTrackIndex >= 0) extractor.readSampleData(buffer, 0) else -1
            if (length < 0) {
              decoder.queueInputBuffer(index, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
              inputEnded = true
            } else {
              if (++queued > limit || length > buffer.capacity()) throw UnsupportedVideo()
              decoder.queueInputBuffer(index, 0, length, extractor.sampleTime, 0)
              extractor.advance()
            }
          }
          fed = true
        }
      }
      val index = codecCall { decoder.dequeueOutputBuffer(info, if (fed) 0L else 5_000L) }
      if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        output = codecCall { decoder.outputFormat }
        if (!codecCall { output.isSdr() }) return false
        continue
      }
      if (index < 0) continue
      try {
        if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
          lastOutputMs = SystemClock.elapsedRealtime()
          val ptsUs = info.presentationTimeUs
          if (ptsUs >= 0) {
            val origin = startUs ?: ptsUs.also { startUs = it }
            val candidate = schedule.take(ptsUs - origin)
            if (candidate != null) {
              val image = codecCall { decoder.getOutputImage(index) } ?: return false
              val frame = try { rgb(image, input, output, rotation) } finally { cleanup { image.close() } }
              consume(frame, candidate / 2, ptsUs)
              selected++
            }
          }
        }
        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
      } finally {
        cleanup { decoder.releaseOutputBuffer(index, false) }
      }
    }
    // Do not silently train on a decoder that stopped halfway through a take.
    return selected >= 8 && schedule.next >= schedule.count - 1
  }

  private fun rgb(image: Image, input: MediaFormat, output: MediaFormat, rotation: Int): Bitmap {
    val crop = codecCall {
      if (image.format != ImageFormat.YUV_420_888) throw UnsupportedVideo()
      image.cropRect
    }
    val w = crop.width()
    val h = crop.height()
    if (w !in 96..4096 || h !in 96..4096 || w.toLong() * h > 8_900_000) throw UnsupportedVideo()
    val scale = minOf(1.0, edge.toDouble() / maxOf(w, h))
    val dw = ((if (rotation % 180 == 0) w else h) * scale).roundToInt()
    val dh = ((if (rotation % 180 == 0) h else w) * scale).roundToInt()
    if (dw !in 48..1024 || dh !in 48..1024) throw UnsupportedVideo()
    val dest = bitmap ?: Bitmap.createBitmap(dw, dh, Bitmap.Config.ARGB_8888).also { bitmap = it }
    if (dw != dest.width || dh != dest.height) throw UnsupportedVideo()
    val layout = intArrayOf(crop.left, crop.top, w, h, rotation, 0, 0, 0, 0, 0, 0, 0, 0)
    val planes = codecCall {
      val standard = output.int(MediaFormat.KEY_COLOR_STANDARD).takeIf { it != 0 } ?: input.int(MediaFormat.KEY_COLOR_STANDARD)
      val range = output.int(MediaFormat.KEY_COLOR_RANGE).takeIf { it != 0 } ?: input.int(MediaFormat.KEY_COLOR_RANGE)
      if (standard == MediaFormat.COLOR_STANDARD_BT709 || (standard == 0 && maxOf(w, h) >= 1280)) layout[5] = 1
      if (range == MediaFormat.COLOR_RANGE_FULL) layout[6] = 1
      val all = image.planes
      if (all.size != 3) throw UnsupportedVideo()
      Array(3) { i ->
        layout[7 + i*2] = all[i].rowStride
        layout[8 + i*2] = all[i].pixelStride
        all[i].buffer.slice()
      }
    }
    if (!convert(dest, planes[0], planes[1], planes[2], layout)) throw UnsupportedVideo()
    return dest
  }
}

package app.keepspace.nativecore

/** Two candidate times per quality window. A decoded frame belongs to at most
 * one slot, including after an edit-list gap or in variable-frame-rate video. */
internal class ViewSchedule(val durationUs: Long, val count: Int) {
  init {
    require(durationUs in 1L..180_000_000L && count in 1..128)
  }
  var next = 0
    private set
  private var lastPts = -1L
  val complete get() = next == count
  val progress get() = next.toDouble() / count

  fun target(index: Int): Long = durationUs * (2 * index + 1) / (2 * count)

  fun take(ptsUs: Long): Int? {
    if (complete || ptsUs <= lastPts || ptsUs >= durationUs) return null
    lastPts = ptsUs
    if (ptsUs < target(next)) return null
    while (next + 1 < count && ptsUs >= target(next + 1)) next++
    return next++
  }
}

/** The end of a track is determined by MediaExtractor's track index or advance().
 * AAC priming packets can have negative timestamps, including -1 microsecond. */
internal class AudioExcerpt {
  private var origin = -1L
  private var last = -1L
  val hasDuration get() = last > 0L
  fun finished(ptsUs: Long) = origin >= 0L && ptsUs >= origin && ptsUs - origin >= 20_000_000L

  fun accept(ptsUs: Long): Long? {
    if (ptsUs < 0L || finished(ptsUs)) return null
    if (origin < 0L) origin = ptsUs
    val relative = ptsUs - origin
    if (relative <= last) return null
    last = relative
    return relative
  }
}

/** Full decoding is useful for dense sampling, particularly for long GOPs.
 * Bound worst-case work on high-speed captures and long, high-resolution clips. */
internal fun sequentialLimit(width: Int, height: Int, count: Int): Int {
  if (width !in 96..4096 || height !in 96..4096 || count !in 1..128) return 0
  val pixels = width.toLong() * height
  if (pixels > 8_900_000L) return 0
  return minOf(maxOf(600, count * 36), 3600, (5_000_000_000L / pixels).toInt())
}

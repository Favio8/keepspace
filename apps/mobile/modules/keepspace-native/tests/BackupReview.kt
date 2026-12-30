package app.keepspace.nativecore

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.file.Files
import java.security.MessageDigest

/** Host-JVM regression for the actual Android stream codec and recovery journal.
 * Run from the repository root. Optional --fixture writes a cross-reader sample.
 */
private val noop: (Long, Long) -> Unit = { _, _ -> }
private val catalog = """{"createdAt":"2026-01-02T03:04:05.000Z","skippedSpaces":0,"skippedTakes":0,"missingLinks":0,"spaces":[],"captures":[{"id":"c0","ext":"mp4","title":"合成视频","capturedAt":"2026-01-01T10:00:00+08:00","durationSec":3,"location":null,"extractAudio":false,"preset":"balanced","engine":null,"includeEmbeddedLocation":false}],"files":["captures/c0.mp4"]}"""
private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)
private fun hex(bytes: ByteArray) = sha(bytes).joinToString("") { "%02x".format(it.toInt() and 255) }

private var rejectedCases = 0
private fun rejected(block: () -> Unit) {
  try {
    block()
  } catch (_: BackupProblem) {
    rejectedCases++
    return
  } catch (_: IOException) {
    rejectedCases++
    return
  }
  error("Unexpected acceptance of a malformed or cancelled backup")
}

private fun exerciseCodec(dir: File, fixture: File?) {
  val video = File(dir, "input.mp4").apply { writeText("video") }
  val source = BackupArchive.Source(video, video.length(), hex(video.readBytes()))
  val output = ByteArrayOutputStream()
  val expected = BackupArchive.write(output, catalog, listOf(source), noop)
  val bytes = output.toByteArray()
  if (fixture != null) {
    check(fixture.createNewFile()) { "Choose an unused fixture path" }
    fixture.writeBytes(bytes)
  }
  val first = 28 + catalog.toByteArray().size
  check(bytes.size == first + 40 + 5 + 32)
  check(expected.contentEquals(sha(bytes.copyOf(bytes.size - 32))))
  val stage = File(dir, "stage").apply { mkdir() }
  val got = BackupArchive.read(bytes.inputStream(), stage, noop)
  check(got.catalog == catalog && got.sizes == listOf(5L) && got.hashes == listOf(source.expectedHash))
  check(got.digest.contentEquals(expected) && File(stage, "0").readText() == "video")
  val empty = ByteArrayOutputStream()
  BackupArchive.write(empty, "{}", emptyList(), noop)
  check(BackupArchive.read(empty.toByteArray().inputStream(), null, noop).sizes.isEmpty())

  fun bad(data: ByteArray) = rejected { BackupArchive.read(data.inputStream(), null, noop) }
  for (cut in bytes.indices) bad(bytes.copyOf(cut))
  for (i in bytes.indices) bad(bytes.clone().also { it[i] = (it[i].toInt() xor 1).toByte() })
  bad(bytes + 0.toByte())
  bad("PK\u0003\u0004share.zip".toByteArray())
  fun putInt(offset: Int, value: Int) = bytes.clone().also { ByteBuffer.wrap(it).putInt(offset, value) }
  fun putLong(offset: Int, value: Long) = bytes.clone().also { ByteBuffer.wrap(it).putLong(offset, value) }
  bad(putInt(8, 2))
  bad(putInt(12, -1))
  bad(putInt(12, BackupArchive.MAX_METADATA + 1))
  bad(putInt(16, BackupArchive.MAX_FILES + 1))
  bad(putLong(20, BackupArchive.MAX_TOTAL + 1))
  bad(putLong(first, BackupArchive.MAX_FILE + 1))
  val changed = bytes.clone()
  changed[first + 8] = 99
  sha(changed.copyOf(changed.size - 32)).copyInto(changed, changed.size - 32)
  bad(changed) // File-level hash must also match.
  fun failedWrite(s: BackupArchive.Source) = rejected {
    BackupArchive.write(ByteArrayOutputStream(), catalog, listOf(s), noop)
  }
  failedWrite(source.copy(expectedHash = "wrong"))
  failedWrite(source.copy(size = 6L))
  failedWrite(source.copy(size = BackupArchive.MAX_FILE + 1))
  val cancel: (Long, Long) -> Unit = { _, _ -> throw BackupProblem("cancel", "cancel") }
  rejected { BackupArchive.write(ByteArrayOutputStream(), catalog, listOf(source), cancel) }
  rejected { BackupArchive.read(bytes.inputStream(), null, cancel) }
  println("Codec passed $rejectedCases corruption, limit and cancellation checks")
}

private fun exerciseStorage(dir: File) {
  val docs = File(dir, "files").apply { mkdir() }
  val cache = File(dir, "cache").apply { mkdir() }
  val privateDir = File(dir, "private").apply { mkdir() }
  fun storage() = BackupStorage(docs, cache, privateDir) { check(it.isDirectory) }
  val store = storage()
  val uid = "11111111-2222-3333-4444-555555555555"
  val capture = "captures/$uid.mov"
  val album = "local~space_1"
  val allowed = listOf(
    "vault/node~s/scene.splat", "vault/node~s/offline/gen_0001/versions/v_1/scene.ply",
    "vault/node~s/attachments/上海.jpg", "vault/node~s/ambient.m4a", "vault/local~s/cover.jpg",
    "Camera/$uid.mp4", "ImagePicker/$uid.mp4", capture
  )
  check(store.sizes(allowed) == allowed.map { 0.0 })
  for (path in listOf(
    "../captures/a.mp4", "vault/a/../../private.jpg", "capture/a.mp4", "captures/settings.json",
    "file:///other.jpg", "vault/n/attachments/%2e%2e.jpg", "cache/Camera/$uid.mp4",
    "SQLite/keepspace.db", "/vault/a/scene.ply", "vault/x/attachments/..\\private.jpg", "vault/../manifest.json"
  )) rejected { store.sizes(listOf(path)) }
  rejected { store.sources(listOf("vault/s/manifest.json"), listOf(1.0), listOf("")) }
  val existing = File(docs, "vault/local~existing/manifest.json")
  existing.parentFile.mkdirs()
  existing.writeText("old")
  store.begin()
  rejected { store.prepare(emptyList(), listOf("local~existing"), listOf("{}"), "receipt") {} }
  check(existing.readText() == "old")
  store.discard()
  val orig = File(docs, capture)
  orig.parentFile.mkdirs()
  orig.writeText("original")
  File(store.begin(), "0").writeText("other")
  rejected { store.prepare(listOf(capture), emptyList(), emptyList(), "receipt") {} }
  check(orig.readText() == "original")
  store.discard()
  val other = "captures/11111111-2222-3333-4444-555555555556.mp4"
  File(store.begin(), "0").writeText("cancelled")
  rejected {
    store.prepare(listOf(other), emptyList(), emptyList(), "receipt") { throw BackupProblem("cancel", "cancel") }
  }
  check(storage().recover() == null && !File(docs, other).exists())
  for (dest in listOf("vault/$album/../other.jpg", "SQLite/test.mp4", "vault/wrong/scene.splat", "vault/$album/manifest.json")) {
    File(store.begin(), "0").writeText("reject")
    rejected { store.prepare(listOf(dest), listOf(album), listOf("{}"), "receipt") {} }
    store.discard()
  }
  val parts = store.begin()
  val media = listOf("mov", "scene", "photo", "audio", "poster")
  media.forEachIndexed { i, value -> File(parts, i.toString()).writeText(value) }
  val paths = listOf(other, "vault/$album/scene.splat", "vault/$album/attachments/p0.jpg",
    "vault/$album/ambient.m4a", "vault/$album/cover.jpg")
  store.prepare(paths, listOf(album), listOf("manifest"), "test receipt") {}
  check(!store.discard() && paths.none { File(docs, it).exists() })
  // Simulate process death on the boundary between the two directories.
  check(File(parts.parentFile, "prepared/$other").renameTo(File(docs, other)))
  val reboot = storage()
  check(reboot.recover() == "test receipt")
  check(reboot.recover() == "test receipt")
  check(paths.map { File(docs, it).readText() } == media)
  check(File(docs, "vault/$album/manifest.json").readText() == "manifest")
  check(orig.readText() == "original" && existing.readText() == "old")
  reboot.finish()
  check(storage().recover() == null)
  println("Storage passed path, collision, cancellation and interrupted rename checks")
}

private fun exerciseStreaming(dir: File) {
  val video = File(dir, "long.mp4")
  val size = 96L * 1024 * 1024 + 37
  RandomAccessFile(video, "rw").use { file ->
    file.setLength(size)
    for (offset in listOf(0L, 262143L, size - 8)) {
      file.seek(offset)
      file.writeLong(offset + 7)
    }
  }
  val output = File(dir, "large.ksbackup")
  val parts = File(dir, "large-stage").apply { mkdir() }
  var chunks = 0
  val progress: (Long, Long) -> Unit = { done, total -> check(done <= total && total == size); chunks++ }
  val digest = output.outputStream().buffered(65536).use {
    BackupArchive.write(it, catalog, listOf(BackupArchive.Source(video, size, "")), progress)
  }
  val verified = output.inputStream().buffered(65536).use { BackupArchive.read(it, null, progress) }
  check(verified.digest.contentEquals(digest))
  val actual = output.inputStream().buffered(65536).use { BackupArchive.read(it, parts, progress) }
  check(actual.digest.contentEquals(digest) && actual.sizes.single() == size)
  check(File(parts, "0").length() == size && chunks > 3 * 384)
  check(Files.mismatch(video.toPath(), File(parts, "0").toPath()) == -1L)
  println("Restored $size bytes with " + Runtime.getRuntime().maxMemory() + " bytes of heap and $chunks progress calls")
}

fun main(args: Array<String>) {
  val workspace = File("tmp").canonicalFile
  val base = File(args.firstOrNull() ?: "tmp/backup-finish").canonicalFile
  check(base.parentFile == workspace && base.name.startsWith("backup-"))
  check(base.isDirectory || base.mkdirs())
  val test = Files.createTempDirectory(base.toPath(), "jvm-").toFile().canonicalFile
  try {
    val fixture = if (args.getOrNull(1) == "--fixture") File(base, "kotlin.ksbackup") else null
    exerciseCodec(test, fixture)
    exerciseStorage(test)
    exerciseStreaming(test)
  } finally {
    check(test.parentFile == base && test.name.startsWith("jvm-"))
    check(test.deleteRecursively())
  }
}

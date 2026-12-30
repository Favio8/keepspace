package app.keepspace.nativecore

import java.io.File
import java.io.IOException

/**
 * An interrupted import has only two states. Without a receipt all work is
 * disposable. With a durable receipt we finish publishing the prepared files,
 * then JS inserts the local-only rows and acknowledges the receipt. Replaying
 * never regenerates IDs, edits an existing space, or deletes a user's take.
 */
internal class BackupStorage(
  documents: File,
  cache: File,
  privateDir: File,
  private val syncDir: (File) -> Unit
) {
  private val files = documents.canonicalFile
  private val cameraCache = cache.canonicalFile
  private val root = child(privateDir.canonicalFile, "keepspace-restore-v1")
  private val parts = File(root, "parts")
  private val prepared = File(root, "prepared")
  private val receipt = File(root, "receipt")

  private fun child(parent: File, relative: String): File {
    val entry = File(parent, relative)
    checkBackup(entry.canonicalFile == entry && entry.path.startsWith(parent.path + File.separator), BAD_PATH)
    return entry
  }

  private fun source(path: String): File {
    checkBackup(path.length <= 768 && !path.contains(".."), BAD_PATH)
    if (CAMERA.matches(path)) return child(cameraCache, path)
    checkBackup(TAKE.matches(path) || ASSET.matches(path) || PHOTO.matches(path), BAD_PATH)
    return child(files, path)
  }

  /** Only stat app-owned media. A manifest is never an exportable raw file. */
  fun sizes(paths: List<String>): List<Double> {
    checkBackup(paths.size <= BackupArchive.MAX_FILES)
    return paths.map { path ->
      if (MANIFEST.matches(path)) {
        checkBackup(!path.contains(".."), BAD_PATH)
        for (suffix in listOf("", ".tmp", ".previous")) {
          val file = child(files, path + suffix)
          checkBackup(file.length() <= BackupArchive.MAX_METADATA, "单个空间清单过大，请先检查本机资料")
        }
        child(files, path).length().toDouble()
      } else {
        val file = source(path)
        if (file.isFile) file.length().toDouble() else 0.0
      }
    }
  }

  fun sources(paths: List<String>, sizes: List<Double>, hashes: List<String>): List<BackupArchive.Source> {
    checkBackup(paths.size <= BackupArchive.MAX_FILES && sizes.size == paths.size && hashes.size == paths.size)
    return paths.mapIndexed { i, path ->
      val size = sizes[i]
      checkBackup(size.toLong().toDouble() == size)
      BackupArchive.Source(source(path), size.toLong(), hashes[i])
    }
  }

  private fun ensureDirectory(dir: File) {
    if (!dir.isDirectory && !dir.mkdirs()) throw IOException()
  }

  private fun writeNew(file: File, text: String, limit: Int = BackupArchive.MAX_METADATA) {
    val bytes = text.toByteArray(Charsets.UTF_8)
    checkBackup(bytes.size in 1..limit, "恢复清单过大")
    checkBackup(file.createNewFile(), CONFLICT)
    file.outputStream().use {
      it.write(bytes)
      it.fd.sync()
    }
  }

  private fun moveNew(from: File, to: File) {
    checkBackup(!to.exists(), CONFLICT)
    if (!from.renameTo(to)) throw IOException()
  }

  private fun children(dir: File): Array<File> = dir.listFiles() ?: throw IOException()

  // No recursive remove outside the single private staging directory. In
  // particular, never follow an unexpected link while removing stale parts.
  private fun removeStaging(entry: File = root) {
    if (!entry.exists()) return
    checkBackup(entry.canonicalFile == entry, BAD_PATH)
    if (entry.isDirectory) children(entry).forEach { removeStaging(it) }
    if (!entry.delete()) throw IOException()
  }

  fun begin(): File {
    checkBackup(!receipt.exists(), "请先继续上次中断的恢复")
    removeStaging()
    ensureDirectory(parts)
    return parts
  }

  fun discard(): Boolean {
    if (receipt.exists()) return false
    removeStaging()
    return true
  }

  /** JS has verified the complete catalog and chosen fresh destinations. */
  fun prepare(
    targets: List<String>, spaceIds: List<String>, documents: List<String>, summary: String,
    checkCancelled: () -> Unit
  ) {
    checkBackup(!receipt.exists() && parts.isDirectory && !prepared.exists())
    checkBackup(targets.size <= BackupArchive.MAX_FILES && targets.size == children(parts).size)
    checkBackup(spaceIds.size == documents.size && spaceIds.size <= BackupArchive.MAX_FILES)
    val spaces = spaceIds.toSet()
    checkBackup(spaces.size == spaceIds.size)
    val vault = File(prepared, "vault")
    val takes = File(prepared, "captures")
    ensureDirectory(vault)
    ensureDirectory(takes)
    spaceIds.forEachIndexed { index, id ->
      checkCancelled()
      checkBackup(LOCAL.matches(id), BAD_PATH)
      checkBackup(!child(files, "vault/" + id).exists(), CONFLICT)
      val folder = child(vault, id)
      ensureDirectory(folder)
      writeNew(File(folder, "manifest.json"), documents[index])
    }
    targets.forEachIndexed { index, path ->
      checkCancelled()
      if (DEST_TAKE.matches(path)) {
        checkBackup(!child(files, path).exists(), CONFLICT)
      } else {
        val match = DEST_ASSET.matchEntire(path)
        checkBackup(match != null && match.groupValues[1] in spaces, BAD_PATH)
      }
      val target = child(prepared, path)
      ensureDirectory(target.parentFile!!)
      moveNew(child(parts, index.toString()), target)
    }
    // Persist the entire prepared tree before making the commit point visible.
    for (dir in prepared.walkBottomUp().filter { it.isDirectory }) {
      checkCancelled()
      syncDir(dir)
    }
    val tmp = File(root, "receipt.tmp")
    writeNew(tmp, summary, MAX_RECEIPT)
    syncDir(root)
    syncDir(root.parentFile!!)
    checkCancelled()
    moveNew(tmp, receipt)
    syncDir(root)
  }

  fun recover(): String? {
    if (!receipt.exists()) {
      discard()
      return null
    }
    checkBackup(receipt.isFile && receipt.length() in 1..MAX_RECEIPT.toLong())
    val summary = receipt.readText(Charsets.UTF_8)
    // A directory rename publishes the manifest and *all* its assets together.
    // A missing source on the next run means the rename already succeeded.
    for (name in listOf("captures", "vault")) {
      val source = child(prepared, name)
      val dest = child(files, name)
      ensureDirectory(dest)
      for (entry in children(source)) {
        checkBackup(if (name == "captures") {
          entry.isFile && DEST_TAKE.matches("captures/" + entry.name)
        } else {
          entry.isDirectory && LOCAL.matches(entry.name)
        }, BAD_PATH)
        moveNew(child(source, entry.name), child(dest, entry.name))
      }
      syncDir(dest)
      syncDir(source)
    }
    syncDir(files)
    return summary
  }

  fun finish() {
    checkBackup(receipt.exists() && listOf("captures", "vault").all { children(child(prepared, it)).isEmpty() })
    if (!receipt.delete()) throw IOException()
    syncDir(root)
    removeStaging()
  }

  companion object {
    // Import expands compact cN aliases to UUIDs and adds the verified size
    // and SHA-256 for every take. A valid 8 MiB catalog must still fit.
    private const val MAX_RECEIPT = BackupArchive.MAX_METADATA + BackupArchive.MAX_FILES * 192 + 4096
    private const val BAD_PATH = "备份包含不受支持的文件路径"
    private const val CONFLICT = "目标文件已存在，未覆盖任何原文件"
    private const val UUID = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
    private const val SPACE = "vault/[a-zA-Z0-9][a-zA-Z0-9_.~-]{0,219}/"
    private const val LOCAL_ID = "local~[a-zA-Z0-9_]{1,60}"
    private const val IMAGE = "(?:jpe?g|png|webp)"
    private const val MODEL = "(?:ply|spz|splat)"
    private const val AUDIO = "(?:m4a|mp3|wav|aac|ogg|opus)"
    private val MANIFEST = Regex(SPACE + "manifest\\.json")
    private val TAKE = Regex("captures/[a-zA-Z0-9_-]{1,96}\\.(?i:mp4|mov)")
    private val CAMERA = Regex("(?:Camera|ImagePicker)/" + UUID + "\\.mp4")
    private val ASSET = Regex(
      SPACE + "(?:offline/[a-zA-Z0-9_.-]{1,128}/)?(?:versions/[a-zA-Z0-9_.-]{1,128}/)?" +
        "[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,191}\\.(?i:" + MODEL + "|" + IMAGE + "|" + AUDIO + ")"
    )
    private val PHOTO = Regex(
      SPACE + "attachments/[^./\\\\:*?\"<>|%#\\p{Cc}][^/\\\\:*?\"<>|%#\\p{Cc}]{0,243}\\.(?i:" + IMAGE + ")"
    )
    private val LOCAL = Regex(LOCAL_ID)
    private val DEST_TAKE = Regex("captures/" + UUID + "\\.(?:mp4|mov)")
    private val DEST_ASSET = Regex(
      "vault/(" + LOCAL_ID + ")/(?:scene\\." + MODEL + "|ambient\\." + AUDIO + "|cover\\." + IMAGE +
        "|attachments/p[0-9]{1,5}\\." + IMAGE + ")"
    )
  }
}

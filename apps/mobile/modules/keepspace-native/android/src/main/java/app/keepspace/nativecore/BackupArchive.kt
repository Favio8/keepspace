package app.keepspace.nativecore

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.security.DigestInputStream
import java.security.DigestOutputStream
import java.security.MessageDigest

internal class BackupProblem(val reason: String, val hint: String) : Exception(hint)

internal fun checkBackup(ok: Boolean, hint: String = "备份清单无效或文件损坏") {
  if (!ok) throw BackupProblem("ERR_BACKUP_INVALID", hint)
}

/**
 * KSBACKUP v1. The metadata is UTF-8 JSON, opaque to this layer. File records
 * are positional, never filesystem paths. See docs/PHONE_BACKUP.zh-CN.md.
 * The codec works on pipes and does not require seeking or a second local copy.
 */
internal object BackupArchive {
  const val MAX_METADATA = 8 * 1024 * 1024
  const val MAX_FILES = 16384
  const val MAX_FILE = 16L shl 30
  const val MAX_TOTAL = 128L shl 30
  private val MAGIC = "KSBACKUP".toByteArray(Charsets.US_ASCII)
  private const val VERSION = 1
  private const val BUFFER = 256 * 1024
  private const val LIMIT = "备份超过容量或文件数量限制"
  private const val CORRUPT = "备份校验失败，请使用完整的原始备份文件"
  private const val CHANGED = "本机原片或空间文件已变化，未生成有效备份。请检查原文件后重试"

  data class Source(val file: File, val size: Long, val expectedHash: String)
  data class Result(val catalog: String, val sizes: List<Long>, val hashes: List<String>, val digest: ByteArray)

  private fun sha256() = MessageDigest.getInstance("SHA-256")

  private fun ByteArray.hex(): String {
    val alphabet = "0123456789abcdef"
    val result = CharArray(size * 2)
    forEachIndexed { i, b ->
      result[i * 2] = alphabet[(b.toInt() ushr 4) and 15]
      result[i * 2 + 1] = alphabet[b.toInt() and 15]
    }
    return String(result)
  }

  private fun copy(
    input: InputStream, output: OutputStream?, buffer: ByteArray, size: Long,
    offset: Long, total: Long, progress: (Long, Long) -> Unit
  ): ByteArray {
    val digest = sha256()
    var done = 0L
    while (done < size) {
      progress(offset + done, total)
      val n = input.read(buffer, 0, minOf(buffer.size.toLong(), size - done).toInt())
      if (n <= 0) throw EOFException()
      digest.update(buffer, 0, n)
      output?.write(buffer, 0, n)
      done += n
    }
    return digest.digest()
  }

  fun write(
    stream: OutputStream, catalog: String, sources: List<Source>,
    progress: (Long, Long) -> Unit
  ): ByteArray {
    val json = catalog.toByteArray(Charsets.UTF_8)
    checkBackup(json.size in 1..MAX_METADATA && sources.size <= MAX_FILES, LIMIT)
    var total = 0L
    sources.forEach {
      checkBackup(it.size in 1..MAX_FILE && it.size <= MAX_TOTAL - total, LIMIT)
      total += it.size
    }
    val envelope = sha256()
    val output = DataOutputStream(DigestOutputStream(stream, envelope))
    val buffer = ByteArray(BUFFER)
    output.write(MAGIC)
    output.writeInt(VERSION)
    output.writeInt(json.size)
    output.writeInt(sources.size)
    output.writeLong(total)
    output.write(json)
    var offset = 0L
    for (source in sources) {
      checkBackup(source.file.isFile && source.file.length() == source.size, CHANGED)
      output.writeLong(source.size)
      val hash = source.file.inputStream().use { input ->
        val bytes = copy(input, output, buffer, source.size, offset, total, progress)
        checkBackup(input.read() == -1, CHANGED)
        bytes
      }
      checkBackup(source.expectedHash.isEmpty() || hash.hex() == source.expectedHash, CHANGED)
      output.write(hash)
      offset += source.size
    }
    progress(total, total)
    // The trailer itself is deliberately outside the envelope digest.
    val digest = envelope.digest()
    stream.write(digest)
    stream.flush()
    return digest
  }

  /** With no stage the exporter verifies the exact SAF document it just closed. */
  fun read(
    stream: InputStream, stage: File?, progress: (Long, Long) -> Unit
  ): Result {
    val envelope = sha256()
    val input = DataInputStream(DigestInputStream(stream, envelope))
    val magic = ByteArray(MAGIC.size)
    input.readFully(magic)
    checkBackup(magic.contentEquals(MAGIC), "请选择 KeepSpace 手机备份（.ksbackup），分享 ZIP 不能用于恢复")
    checkBackup(input.readInt() == VERSION, "此备份版本暂不支持，请更新 KeepSpace")
    val length = input.readInt()
    val count = input.readInt()
    val total = input.readLong()
    checkBackup(length in 1..MAX_METADATA && count in 0..MAX_FILES && total in 0..MAX_TOTAL, LIMIT)
    checkBackup(total >= count && total <= MAX_FILE * count)
    val metadata = ByteArray(length)
    input.readFully(metadata)
    val catalog = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(metadata)).toString()
    if (stage != null) {
      val reserve = (64L shl 20) + 2L * length + 8192L * count
      if (stage.usableSpace < total + reserve) {
        throw BackupProblem("ERR_BACKUP_SPACE", "手机空间不足。请腾出至少 " +
          ((total + reserve + 1048575) / 1048576) + " MB 可用空间再恢复")
      }
    }
    val buffer = ByteArray(BUFFER)
    val sizes = ArrayList<Long>(count)
    val hashes = ArrayList<String>(count)
    val expected = ByteArray(32)
    var offset = 0L
    repeat(count) { index ->
      val size = input.readLong()
      checkBackup(size in 1..MAX_FILE && size <= total - offset, LIMIT)
      val hash = stage?.let { FileOutputStream(File(it, index.toString())) }.use { output ->
        val bytes = copy(input, output, buffer, size, offset, total, progress)
        output?.fd?.sync()
        bytes
      }
      input.readFully(expected)
      checkBackup(hash.contentEquals(expected), CORRUPT)
      sizes.add(size)
      hashes.add(hash.hex())
      offset += size
    }
    checkBackup(offset == total, CORRUPT)
    val digest = envelope.digest()
    input.readFully(expected)
    checkBackup(digest.contentEquals(expected) && input.read() == -1, CORRUPT)
    progress(total, total)
    return Result(catalog, sizes, hashes, digest)
  }
}

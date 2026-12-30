package app.keepspace.nativecore

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class BackupModule : Module() {
  private data class Picker(
    val code: Int, val promise: Promise, val action: (ContentResolver, Uri) -> Any?
  )

  private var picker: Picker? = null
  private val cancelled = AtomicBoolean(false)
  private val storage by lazy {
    val context = requireNotNull(appContext.reactContext).applicationContext
    BackupStorage(context.filesDir, context.cacheDir, context.noBackupFilesDir, ::syncDirectory)
  }

  override fun definition() = ModuleDefinition {
    Name("KeepSpaceBackup")
    Events(PROGRESS)

    AsyncFunction("sizes") { paths: List<String>, promise: Promise ->
      runIO(promise) { storage.sizes(paths) }
    }

    AsyncFunction("exportBackup") {
      catalog: String, paths: List<String>, sizes: List<Double>, hashes: List<String>, promise: Promise ->
      choose(CREATE, promise) { resolver, uri ->
        val sources = storage.sources(paths, sizes, hashes)
        export(resolver, uri, catalog, sources)
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("importBackup") { promise: Promise ->
      choose(OPEN, promise) { resolver, uri ->
        val stage = storage.begin()
        try {
          val result = read(resolver, uri, stage)
          mapOf("catalog" to result.catalog, "sizes" to result.sizes.map { it.toDouble() }, "hashes" to result.hashes)
        } catch (error: Exception) {
          storage.discard()
          throw error
        }
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("prepareRestore") {
      targets: List<String>, ids: List<String>, documents: List<String>, receipt: String, promise: Promise ->
      runIO(promise) {
        storage.prepare(targets, ids, documents, receipt, ::checkCancelled)
        true
      }
    }
    AsyncFunction("recoverRestore") { promise: Promise -> runIO(promise) { storage.recover() } }
    AsyncFunction("finishRestore") { promise: Promise -> runIO(promise) { storage.finish(); true } }
    AsyncFunction("discardRestore") { promise: Promise -> runIO(promise) { storage.discard() } }
    Function("cancelBackup") { cancelled.set(true) }

    OnActivityResult { activity, (code, result, data) ->
      val current = picker
      if (current != null && current.code == code) {
        picker = null
        val uri = data?.data
        if (result == Activity.RESULT_CANCELED) {
          current.promise.resolve(null)
        } else if (result != Activity.RESULT_OK || uri == null || uri.scheme != ContentResolver.SCHEME_CONTENT) {
          current.promise.reject("ERR_BACKUP_PICKER", "无法访问所选文档，请换一个存储位置", null)
        } else {
          val resolver = activity.applicationContext.contentResolver
          runIO(current.promise) { current.action(resolver, uri) }
        }
      }
    }
    OnDestroy {
      cancelled.set(true)
      picker = null
    }
  }

  private fun choose(code: Int, promise: Promise, action: (ContentResolver, Uri) -> Any?) {
    if (picker != null) {
      promise.reject("ERR_BACKUP_BUSY", "请先关闭已打开的文件选择器", null)
      return
    }
    val creating = code == CREATE
    val intent = Intent(if (creating) Intent.ACTION_CREATE_DOCUMENT else Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      // Some document providers label unknown extensions as ZIP, octet-stream
      // or a vendor MIME type. Validate the bytes, not the provider's label.
      type = if (creating) "application/octet-stream" else "*/*"
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      if (creating) {
        addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        putExtra(Intent.EXTRA_TITLE, "KeepSpace-" + System.currentTimeMillis() + ".ksbackup")
      }
    }
    cancelled.set(false)
    picker = Picker(code, promise, action)
    try {
      appContext.throwingActivity.startActivityForResult(intent, code)
    } catch (_: Exception) {
      picker = null
      promise.reject("ERR_BACKUP_PICKER", "无法打开系统文件选择器，请检查系统文件应用", null)
    }
  }

  private fun runIO(promise: Promise, work: () -> Any?) {
    worker.execute {
      try {
        promise.resolve(work())
      } catch (e: BackupProblem) {
        promise.reject(e.reason, e.hint, null)
      } catch (_: EOFException) {
        promise.reject("ERR_BACKUP_SHORT", "文件不完整，校验未通过。请重新备份或重新复制完整文件", null)
      } catch (_: Exception) {
        // Never expose native paths or content-provider details in UI/logs.
        promise.reject("ERR_BACKUP_IO", "无法读写备份，请检查存储空间和文件权限，或改用本机文件夹", null)
      }
    }
  }

  private fun checkCancelled() {
    if (cancelled.get()) throw BackupProblem("ERR_BACKUP_CANCELLED", "已取消")
  }

  private fun progress(phase: String): (Long, Long) -> Unit {
    var last = 0L
    return { done, total ->
      checkCancelled()
      val now = System.nanoTime()
      if (done == total || last == 0L || now - last >= 150_000_000L) {
        last = now
        sendEvent(PROGRESS, mapOf("phase" to phase, "done" to done.toDouble(), "total" to total.toDouble()))
      }
    }
  }

  private fun read(resolver: ContentResolver, uri: Uri, stage: File?): BackupArchive.Result {
    val stream = resolver.openInputStream(uri) ?: throw IOException()
    return stream.buffered(64 * 1024).use {
      BackupArchive.read(it, stage, progress(if (stage == null) "verify" else "read"))
    }
  }

  private fun export(
    resolver: ContentResolver, uri: Uri, catalog: String, sources: List<BackupArchive.Source>
  ): Boolean {
    // ACTION_CREATE_DOCUMENT returns a new URI. Also refuse a non-empty result
    // from a provider offering to replace an existing document.
    resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use {
      checkBackup(!it.moveToFirst() || it.isNull(0) || it.getLong(0) <= 0, "文件已存在，请选择新的备份文件名")
    }
    try {
      checkCancelled()
      val stream = resolver.openOutputStream(uri, "w") ?: throw IOException()
      val digest = stream.buffered(64 * 1024).use {
        BackupArchive.write(it, catalog, sources, progress("write"))
      }
      checkCancelled()
      val verified = read(resolver, uri, null)
      checkBackup(digest.contentEquals(verified.digest), "写入后的备份校验失败，请更换存储位置")
      return true
    } catch (error: Exception) {
      // Never delete a URI from OPEN_DOCUMENT. Providers may refuse removal;
      // an incomplete document cannot pass the trailer and length checks.
      val removed = runCatching { DocumentsContract.deleteDocument(resolver, uri) }.getOrDefault(false)
      if (!removed) throw BackupProblem("ERR_BACKUP_PARTIAL", "备份未完成，请删除刚创建的未校验文件后重试")
      throw error
    }
  }

  private fun syncDirectory(directory: File) {
    if (!directory.isDirectory) throw IOException()
    val fd = Os.open(directory.path, OsConstants.O_RDONLY, 0)
    try {
      Os.fsync(fd)
    } finally {
      Os.close(fd)
    }
  }

  companion object {
    private const val PROGRESS = "onBackupProgress"
    private const val CREATE = 0x4B31
    private const val OPEN = 0x4B32
    // Serial across JS reloads. No archive I/O blocks Expo's shared module queue.
    private val worker = Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "KeepSpaceBackup") }
  }
}

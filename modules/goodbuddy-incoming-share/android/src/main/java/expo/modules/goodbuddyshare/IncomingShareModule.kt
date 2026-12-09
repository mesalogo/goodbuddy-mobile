package expo.modules.goodbuddyshare

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Process
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Patterns
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.sharing.SharingSingleton
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.UUID

private const val MAX_FILE_BYTES = 8 * 1024 * 1024
private const val MAX_TEXT_BYTES = 64000

internal fun readBounded(input: InputStream): ByteArray {
  val output = ByteArrayOutputStream()
  val buffer = ByteArray(32 * 1024)
  var total = 0
  while (true) {
    // Read at most one byte beyond the limit to distinguish exact-limit EOF.
    val count = input.read(buffer, 0, minOf(buffer.size, MAX_FILE_BYTES - total + 1))
    if (count < 0) break
    if (count == 0) throw IllegalStateException("Shared file stream made no progress")
    if (count > MAX_FILE_BYTES - total) throw IllegalArgumentException("Shared file exceeds 8 MiB")
    output.write(buffer, 0, count)
    total += count
  }
  return output.toByteArray()
}

/**
 * Uses Expo Sharing's existing intent owner, but never its URL resolver or
 * unbounded cache copy. JS cannot supply an arbitrary URI to this module.
 * Snapshot/clear are serialized with the activity's intent delivery on MAIN.
 */
class IncomingShareModule : Module() {
  private data class Snapshot(val intent: Intent, val token: String)
  @Volatile private var latest: Snapshot? = null

  private fun streamUri(intent: Intent): Uri? {
    return if (Build.VERSION.SDK_INT >= 33) {
      intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
    }
  }

  private fun allowedMime(mime: String): Boolean =
    mime.startsWith("image/") || mime in setOf(
      "text/plain", "application/pdf", "application/octet-stream",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    )

  private fun snapshot(): Map<String, Any> {
    val intent = SharingSingleton.intent ?: run {
      latest = null
      return mapOf("kind" to "empty")
    }
    val current = latest?.takeIf { it.intent === intent }
      ?: Snapshot(intent, UUID.randomUUID().toString()).also { latest = it }
    val unsupported = mapOf("kind" to "unsupported", "token" to current.token)
    if (intent.action != Intent.ACTION_SEND) return unsupported
    val mime = intent.type ?: return unsupported
    if (!allowedMime(mime) || mime.length > 100) return unsupported
    return try {
      val uri = streamUri(intent)
      if (uri != null) {
        if (uri.scheme != "content" || uri.authority.isNullOrBlank() ||
          intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) return unsupported
        mapOf("kind" to "file", "token" to current.token, "mimeType" to mime)
      } else if (mime == "text/plain") {
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: return unsupported
        if (text.length > MAX_TEXT_BYTES || text.isBlank() || text.contains('\u0000') ||
          text.toByteArray(Charsets.UTF_8).size > MAX_TEXT_BYTES) return unsupported
        mapOf("kind" to if (Patterns.WEB_URL.matcher(text).matches()) "url" else "text",
          "token" to current.token, "text" to text)
      } else unsupported
    } catch (_: Exception) { unsupported }
  }

  override fun definition() = ModuleDefinition {
    Name("GoodBuddyIncomingShare")

    AsyncFunction("snapshot") { snapshot() }.runOnQueue(Queues.MAIN)

    AsyncFunction("clear") { token: String ->
      val current = latest
      if (current == null || current.token != token || SharingSingleton.intent !== current.intent) false
      else {
        SharingSingleton.intent = null
        latest = null
        true
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("readFile") { token: String ->
      val current = latest
      if (current == null || current.token != token || current.intent.action != Intent.ACTION_SEND)
        throw IllegalArgumentException("Share is no longer current")
      val intent = current.intent
      val mime = intent.type ?: throw IllegalArgumentException("Shared MIME missing")
      if (!allowedMime(mime) || intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0)
        throw IllegalArgumentException("Unsupported shared file")
      val uri = streamUri(intent) ?: throw IllegalArgumentException("Shared file missing")
      val authority = uri.authority
      if (uri.scheme != "content" || authority.isNullOrBlank())
        throw IllegalArgumentException("Only granted content URIs are supported")
      val context = appContext.reactContext ?: throw IllegalStateException("Application unavailable")
      // Do not allow an exported activity to serve as a reader of our own
      // providers or providers merely accessible through ambient permissions.
      val provider = context.packageManager.resolveContentProvider(authority, 0)
      if (provider == null || provider.applicationInfo.uid == Process.myUid() ||
        context.checkUriPermission(uri, Process.myPid(), Process.myUid(),
          Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED)
        throw SecurityException("Shared file requires an external read grant")
      val resolver = context.contentResolver
      var name = "Shared-file"
      var declaredSize: Long? = null
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
          if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex).take(240)
          if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) declaredSize = cursor.getLong(sizeIndex)
        }
      }
      if (declaredSize?.let { it > MAX_FILE_BYTES } == true)
        throw IllegalArgumentException("Shared file exceeds 8 MiB")
      val bytes = resolver.openInputStream(uri)?.use(::readBounded)
        ?: throw IllegalStateException("Unable to read shared file")
      if (declaredSize?.let { it >= 0 && it != bytes.size.toLong() } == true)
        throw IllegalStateException("Shared file size changed")
      // Base64 is bounded by the native 8 MiB source limit. No temporary file
      // or arbitrary URI is exposed to JavaScript.
      mapOf("name" to name, "mimeType" to mime, "size" to bytes.size,
        "base64" to Base64.encodeToString(bytes, Base64.NO_WRAP))
    }
  }
}

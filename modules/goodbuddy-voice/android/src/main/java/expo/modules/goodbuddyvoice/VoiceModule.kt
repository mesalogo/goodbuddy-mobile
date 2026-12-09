package expo.modules.goodbuddyvoice

import android.Manifest
import android.content.pm.PackageManager
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.net.Uri
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

private const val MAX_BYTES = 2 * 1024 * 1024L
private const val MAX_DURATION_MS = 120000
private val TOKEN = Regex("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
private val CACHE_NAME = Regex("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\\.m4a")

/** Foreground-only recorder; never resumes a previous capture or opens a network source. */
class VoiceModule : Module() {
  private data class Capture(val token: String, val file: File, var recorder: MediaRecorder?)
  private var capture: Capture? = null
  private var player: MediaPlayer? = null
  private val handler = Handler(Looper.getMainLooper())
  private val context get() = requireNotNull(appContext.reactContext)
  private val cache get() = File(appContext.cacheDirectory, "GoodBuddyVoice")

  private fun requireForeground() {
    check(appContext.currentActivity?.hasWindowFocus() == true) { "Voice requires a visible foreground activity" }
  }
  private fun discard(token: String) {
    val owned = capture?.takeIf { it.token == token } ?: return
    capture = null
    owned.recorder?.let {
      try { it.stop() } catch (_: Exception) {}
      it.release()
    }
    if (owned.file.exists() && !owned.file.delete()) throw IllegalStateException("Voice cache cleanup pending")
  }
  private fun stopPlayback() {
    val owned = player
    player = null
    owned?.release()
  }
  private fun leaveForeground() {
    capture?.token?.let { try { discard(it) } catch (_: Exception) {} }
    stopPlayback()
  }
  private fun clearOldCache() {
    check(cache.isDirectory || cache.mkdirs())
    cache.listFiles()?.filter { it.isFile && CACHE_NAME.matches(it.name) }?.forEach {
      check(it.delete()) { "Voice cache cleanup pending" }
    }
  }
  @Suppress("DEPRECATION")
  private fun start(token: String) {
    requireForeground()
    check(TOKEN.matches(token) && capture == null)
    check(context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
    stopPlayback()
    clearOldCache()
    val file = File(cache, "$token.m4a")
    val recorder = MediaRecorder()
    try {
      recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
      recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      recorder.setAudioSamplingRate(16000)
      recorder.setAudioChannels(1)
      recorder.setAudioEncodingBitRate(64000)
      recorder.setMaxDuration(MAX_DURATION_MS)
      recorder.setMaxFileSize(MAX_BYTES)
      recorder.setOutputFile(file.absolutePath)
      recorder.setOnErrorListener { _, _, _ -> if (capture?.token == token) leaveForeground() }
      recorder.setOnInfoListener { _, what, _ ->
        if (capture?.token == token && (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED ||
            what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED)) leaveForeground()
      }
      recorder.prepare()
      capture = Capture(token, file, recorder)
      recorder.start()
    } catch (e: Exception) {
      capture = null
      recorder.release()
      file.delete()
      throw e
    }
  }
  private fun inspect(file: File): Long {
    check(file.isFile && file.length() in 1..MAX_BYTES) { "Recording exceeds its size limit or is missing" }
    val reader = MediaMetadataRetriever()
    try {
      reader.setDataSource(file.absolutePath)
      check(reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) == "yes")
      check(reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO) != "yes")
      val duration = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0
      check(duration in 1..(MAX_DURATION_MS + 1000L)) { "Recording duration is invalid" }
      return duration
    } finally { reader.release() }
  }
  private fun finish(token: String): Map<String, Any> {
    requireForeground()
    val owned = capture?.takeIf { it.token == token } ?: error("Recording interrupted or expired")
    val recorder = owned.recorder ?: error("Recording already stopped")
    owned.recorder = null
    try { recorder.stop() } finally { recorder.release() }
    val duration = inspect(owned.file)
    return mapOf("uri" to Uri.fromFile(owned.file).toString(), "durationMs" to duration)
  }
  private fun play(uri: String) {
    requireForeground()
    check(capture == null)
    val parsed = Uri.parse(uri)
    check(parsed.scheme == "file" && parsed.authority.isNullOrEmpty() && parsed.query == null && parsed.fragment == null)
    val file = File(requireNotNull(parsed.path)).canonicalFile
    val root = File(appContext.persistentFilesDirectory, "goodbuddy-materials").canonicalFile
    check(file.parentFile?.parentFile == root && file.name.endsWith(".m4a", ignoreCase = true))
    inspect(file)
    stopPlayback()
    val next = MediaPlayer()
    try {
      next.setDataSource(file.absolutePath)
      next.setOnCompletionListener { if (player === next) stopPlayback() }
      next.setOnErrorListener { _, _, _ -> if (player === next) stopPlayback(); true }
      next.prepare()
      next.start()
      player = next
    } catch (e: Exception) { next.release(); throw e }
  }
  override fun definition() = ModuleDefinition {
    Name("GoodBuddyVoice")
    AsyncFunction("start") { token: String -> start(token) }.runOnQueue(Queues.MAIN)
    AsyncFunction("isRecording") { token: String -> capture?.token == token && capture?.recorder != null }.runOnQueue(Queues.MAIN)
    AsyncFunction("finish") { token: String -> finish(token) }.runOnQueue(Queues.MAIN)
    AsyncFunction("discard") { token: String -> discard(token) }.runOnQueue(Queues.MAIN)
    AsyncFunction("play") { uri: String -> play(uri) }.runOnQueue(Queues.MAIN)
    AsyncFunction("stopPlayback") { stopPlayback() }.runOnQueue(Queues.MAIN)
    OnActivityEntersBackground { leaveForeground() }
    OnDestroy { handler.post { leaveForeground() } }
  }
}

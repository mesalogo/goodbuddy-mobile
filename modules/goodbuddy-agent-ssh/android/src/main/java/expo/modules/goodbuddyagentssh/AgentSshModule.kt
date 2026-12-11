package expo.modules.goodbuddyagentssh

import android.util.Base64
import com.jcraft.jsch.*
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

/** One ephemeral foreground SSH channel, pinned before user authentication.
 * No shell/forwarding API, credentials on disk, or trust-on-first-use. */
class AgentSshModule : Module() {
  private data class Link(val token: String, val session: Session, val installation: String, val channel: ChannelExec?, val input: InputStream?, val output: OutputStream?, val registryReads: Int = 0)
  private val lock = Any()
  @Volatile private var link: Link? = null
  private fun close(token: String? = null) {
    val old = synchronized(lock) {
      val current = link
      if (current == null || (token != null && current.token != token)) null
      else { link = null; current }
    }
    old?.channel?.disconnect(); old?.session?.disconnect()
  }
  private fun live(token: String): Link = link?.takeIf { it.token == token } ?: error("Agent SSH link closed")
  override fun definition() = ModuleDefinition {
    Name("GoodBuddyAgentSsh")
    AsyncFunction("open") Coroutine { token: String, host: String, port: Int, user: String, pin: String, installation: String, password: String, privateKey: String ->
      withContext(Dispatchers.IO) {
        require(Regex("[A-Za-z0-9.:-]{1,253}").matches(host) && port in 1..65535 && Regex("[A-Za-z0-9_.-]{1,128}").matches(user))
        require(Regex("[A-Za-z0-9](?:[A-Za-z0-9_-]{0,126}[A-Za-z0-9])?").matches(installation))
        require(Regex("SHA256:[A-Za-z0-9+/]{43}").matches(pin) && token.length <= 128 && password.length <= 4096 && privateKey.length <= 65536)
        require(password.isNotEmpty() || privateKey.isNotEmpty())
        val jsch = JSch()
        jsch.hostKeyRepository = object : HostKeyRepository {
          override fun check(hostname: String?, key: ByteArray?): Int {
            if (key == null) return HostKeyRepository.NOT_INCLUDED
            val actual = "SHA256:" + Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(key), Base64.NO_WRAP or Base64.NO_PADDING)
            return if (MessageDigest.isEqual(actual.toByteArray(), pin.toByteArray())) HostKeyRepository.OK else HostKeyRepository.CHANGED
          }
          override fun add(key: HostKey?, ui: UserInfo?) {}
          override fun remove(host: String?, type: String?) {}
          override fun remove(host: String?, type: String?, key: ByteArray?) {}
          override fun getKnownHostsRepositoryID(): String = "explicit-pin"
          override fun getHostKey(): Array<HostKey> = emptyArray()
          override fun getHostKey(host: String?, type: String?): Array<HostKey> = emptyArray()
        }
        val session = jsch.getSession(user, host, port)
        synchronized(lock) { check(link == null) { "Agent SSH link already open" }; link = Link(token,session,installation,null,null,null) }
        try {
          session.setConfig("StrictHostKeyChecking","yes")
          session.setConfig("PreferredAuthentications",if (privateKey.isNotEmpty()) "publickey" else "password")
          if (privateKey.isNotEmpty()) {
            val bytes = privateKey.toByteArray(Charsets.UTF_8)
            val pass = password.toByteArray(Charsets.UTF_8)
            try { jsch.addIdentity("one-request",bytes,null,pass) } finally { bytes.fill(0); pass.fill(0) }
          } else session.setPassword(password)
          session.timeout = 15000
          session.connect(10000)
          live(token)
          true
        } catch (_: Exception) {
          close(token); session.disconnect(); throw IllegalStateException("SSH authentication or pinned host failed")
        } finally { jsch.removeAllIdentity() }
      }
    }
    // Only the Desktop installation registry, never a caller-supplied path.
    AsyncFunction("readInstallationRegistry") Coroutine { token: String ->
      withContext(Dispatchers.IO) {
        val current=synchronized(lock) {
          val value=live(token)
          check(value.registryReads < 2) { "Registry read budget exhausted" }
          check(value.registryReads == (if(value.channel==null) 0 else 1))
          value.copy(registryReads=value.registryReads+1).also { link=it }
        }
        val sftp=current.session.openChannel("sftp") as ChannelSftp
        try {
          sftp.connect(10000)
          val home=sftp.realpath(".")
          require(home.startsWith("/") && home.length<=4096 &&
            home.none { it.code<32 || it.code==127 || it in "*?[]\\" })
          val base=home.trimEnd('/')
          val parent=base+"/.goodbuddy"
          val agent=parent+"/agent"
          val registry=agent+"/registry.json"
          fun checkedSize(): Long {
            for (path in listOf(home,parent,agent)) {
              val attrs=sftp.lstat(path)
              require(attrs.isDir && !attrs.isLink)
            }
            val attrs=sftp.lstat(registry)
            require(attrs.isReg && !attrs.isLink && attrs.size in 1..1048576L)
            require(sftp.realpath(registry)==registry)
            return attrs.size
          }
          val size=checkedSize()
          val bytes=ByteArrayOutputStream(size.toInt())
          sftp.get(registry).use { input ->
            val buffer=ByteArray(16384)
            while (true) {
              val n=input.read(buffer)
              if(n<0)break
              require(n>0 && bytes.size()+n<=1048576)
              bytes.write(buffer,0,n)
            }
          }
          require(bytes.size().toLong()==size && checkedSize()==size)
          live(token)
          Base64.encodeToString(bytes.toByteArray(),Base64.NO_WRAP)
        } catch (_: Exception) {
          close(token); throw IllegalStateException("Installed Agent registry read not confirmed")
        } finally { sftp.disconnect() }
      }
    }
    AsyncFunction("attach") Coroutine { token: String ->
      withContext(Dispatchers.IO) {
        val current=live(token)
        val session=current.session
        val installation=current.installation
        try {
          check(current.channel==null)
          val channel = session.openChannel("exec") as ChannelExec
          channel.setCommand("exec \"\$HOME/.goodbuddy/agent/installations/$installation/goodbuddy-agent\" attach-or-bootstrap --installation-id $installation")
          channel.setPty(false)
          channel.setErrStream(object : OutputStream() { override fun write(b: Int) {} })
          val input = channel.inputStream; val output = channel.outputStream
          synchronized(lock) { check(link?.token == token); link = Link(token,session,installation,channel,input,output,current.registryReads) }
          channel.connect(10000)
          live(token)
          true
        } catch (_: Exception) {
          close(token); session.disconnect(); throw IllegalStateException("SSH authentication, pinned host or Agent attach failed")
        }
      }
    }
    AsyncFunction("read") Coroutine { token: String, maximum: Int ->
      withContext(Dispatchers.IO) {
        require(maximum in 1..65536)
        val input = requireNotNull(live(token).input)
        val bytes = ByteArray(maximum)
        val n = input.read(bytes)
        if (n <= 0) "" else Base64.encodeToString(bytes,0,n,Base64.NO_WRAP)
      }
    }
    AsyncFunction("write") Coroutine { token: String, encoded: String ->
      withContext(Dispatchers.IO) {
        require(encoded.length <= 1400000)
        val bytes=Base64.decode(encoded,Base64.NO_WRAP)
        val output=requireNotNull(live(token).output)
        synchronized(output) { output.write(bytes); output.flush() }
      }
    }
    AsyncFunction("close") { token: String -> close(token) }
    OnActivityEntersBackground { close() }
    OnDestroy { close() }
  }
}

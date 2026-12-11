package expo.modules.goodbuddyagentssh;

import com.jcraft.jsch.ChannelSftp;
import com.jcraft.jsch.Session;
import com.jcraft.jsch.SftpATTRS;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.IOException;

/** Fixed, bounded, read-only installation registry reader, shared by the
 * Android bridge and the local SFTP transport integration test. */
public final class InstallationRegistryReader {
  private static final int MAX_BYTES = 1024 * 1024;
  private InstallationRegistryReader() {}

  private static void require(boolean condition) throws IOException {
    if (!condition) throw new IOException("Installed Agent registry read not confirmed");
  }

  private static long checkedSize(ChannelSftp sftp, String home, String parent,
      String agent, String registry) throws Exception {
    for (String path : new String[]{home, parent, agent}) {
      SftpATTRS attrs = sftp.lstat(path);
      require(attrs.isDir() && !attrs.isLink());
    }
    SftpATTRS attrs = sftp.lstat(registry);
    require(attrs.isReg() && !attrs.isLink() && attrs.getSize() >= 1 && attrs.getSize() <= MAX_BYTES);
    require(sftp.realpath(registry).equals(registry));
    return attrs.getSize();
  }

  public static byte[] read(Session session) throws Exception {
    ChannelSftp sftp = (ChannelSftp) session.openChannel("sftp");
    try {
      sftp.connect(10000);
      String home = sftp.realpath(".");
      require(home.startsWith("/") && home.length() <= 4096);
      for (int i=0;i<home.length();i++) {
        char c=home.charAt(i);
        require(c>=32 && c!=127 && "*?[]\\".indexOf(c)<0);
      }
      String base = home;
      while (base.endsWith("/")) base=base.substring(0,base.length()-1);
      String parent = base+"/.goodbuddy", agent = parent+"/agent", registry = agent+"/registry.json";
      long size = checkedSize(sftp,home,parent,agent,registry);
      ByteArrayOutputStream bytes = new ByteArrayOutputStream((int) size);
      try (InputStream input = sftp.get(registry)) {
        byte[] buffer=new byte[16384];
        while (true) {
          int n=input.read(buffer);
          if (n<0) break;
          require(n>0 && bytes.size()+n<=MAX_BYTES);
          bytes.write(buffer,0,n);
        }
      }
      require(bytes.size()==size && checkedSize(sftp,home,parent,agent,registry)==size);
      return bytes.toByteArray();
    } finally {
      sftp.disconnect();
    }
  }
}

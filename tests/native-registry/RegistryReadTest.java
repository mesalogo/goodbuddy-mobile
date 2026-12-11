package org.goodbuddy.test.registryreader;

import com.jcraft.jsch.*;
import expo.modules.goodbuddyagentssh.InstallationRegistryReader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Base64;
import java.security.MessageDigest;

public final class RegistryReadTest {
  public static void main(String[] args) throws Exception {
    int port=Integer.parseInt(args[0]);
    String pin=args[1], credential=args[2], mode=args[3];
    System.out.println(check(port,pin,credential,mode,Files.readAllBytes(Path.of(args[4]))));
  }
  public static String check(int port,String pin,String credential,String mode,byte[] expected) throws Exception {
    JSch jsch=new JSch();
    Session session=jsch.getSession("fixture","127.0.0.1",port);
    jsch.setHostKeyRepository(new HostKeyRepository() {
      public int check(String host,byte[] key) {
        try {
          String actual="SHA256:"+Base64.getEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(key));
          return MessageDigest.isEqual(actual.getBytes(),pin.getBytes())?OK:CHANGED;
        } catch(Exception e) { return CHANGED; }
      }
      public void add(HostKey key,UserInfo ui) {}
      public void remove(String host,String type) {}
      public void remove(String host,String type,byte[] key) {}
      public String getKnownHostsRepositoryID() { return "disposable-test"; }
      public HostKey[] getHostKey() { return new HostKey[0]; }
      public HostKey[] getHostKey(String host,String type) { return new HostKey[0]; }
    });
    session.setConfig("StrictHostKeyChecking","yes");
    session.setConfig("PreferredAuthentications","password");
    session.setPassword(credential);
    session.setTimeout(5000);
    try {
      session.connect(5000);
      byte[] actual=InstallationRegistryReader.read(session);
      if (!mode.equals("valid")) throw new AssertionError("Unexpected read success: "+mode);
      if (!Arrays.equals(actual,expected)) throw new AssertionError("Read bytes differ");
      if (!Arrays.equals(InstallationRegistryReader.read(session),expected)) throw new AssertionError("Second read differs");
      return "PASS "+mode+" "+actual.length+" bytes, two reads on one session";
    } catch(Exception error) {
      if(mode.equals("valid"))throw error;
      return "PASS rejected "+mode+" ("+error.getClass().getSimpleName()+")";
    } finally { session.disconnect(); }
  }
}

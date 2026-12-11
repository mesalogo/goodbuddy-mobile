# Local fixed-registry transport checks

The production Android module and these tests share InstallationRegistryReader.java. The fixture is a virtual, loopback-only SFTP service: it does not read actual host files other than its disposable test data and host key, and it rejects commands and writes.

## JVM

Set JAVA_HOME to JDK 17 and JSCH_JAR to the project's JSch 2.28.9 jar. Set SSH2_MODULE to an installed ssh2 package if it is not available to Node's ordinary module resolution. Run:

    bash tests/native-registry/run.sh

The eleven cases check exact repeated reads within one authenticated session, missing/empty/oversized data, nonregular files, symlink ancestors/file, redirected canonical path, short reads, changed size and wrong host key. Server-side evidence counts authentication and file handle opening/closing independently of the reader's report.

## Android

RegistryReadInstrumentation.java and AndroidManifest.xml are a standalone test APK (API 26+, package org.goodbuddy.test.registryreader). Compile the production reader and the two test Java sources with Android SDK/JSch on the classpath, dex the compiled classes and the same JSch jar, package with the manifest, and sign with a disposable test key. The test is deliberately not an instrumentation of the user's installed application. Its only extra permission is INTERNET.

Use a dedicated disposable emulator, map the local fixture's ephemeral loopback port to that same port with adb reverse, and invoke the instrumentation with the fixture's port, disposable pin/credential, case name and base64 expected payload (see the JVM runner's fixture setup). Use the raw instrumentation result and independently check the fixture evidence.json. Remove the mapping, test APK and temporary credentials afterwards. Do not use a real Host or real user credentials.

This verifies the shared Java reader on Android and its actual SSH/SFTP transport, not the Expo bridge, complete managed Agent attach, workspace authorization UI, signed release or installation management.

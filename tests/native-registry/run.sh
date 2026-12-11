#!/usr/bin/env bash
# Local integration test only: no external host or command execution over SSH.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${JSCH_JAR:?Set JSCH_JAR to the project JSch 2.28.9 jar}"
: "${JAVA_HOME:?Set JAVA_HOME to JDK 17}"
tmp=$(mktemp -d)
pid=
trap 'if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi; rm -rf "$tmp"' EXIT
"$JAVA_HOME/bin/javac" -cp "$JSCH_JAR" -d "$tmp" modules/goodbuddy-agent-ssh/android/src/main/java/expo/modules/goodbuddyagentssh/InstallationRegistryReader.java tests/native-registry/RegistryReadTest.java
ssh-keygen -q -t rsa -b 2048 -m PEM -N '' -f "$tmp/key"
pin=$(ssh-keygen -lf "$tmp/key.pub" -E sha256 | awk '{print $2}')
credential=$(openssl rand -hex 16)
printf '{"formatVersion":1,"current":{"fixture":"只读 registry"}}\n' > "$tmp/payload.json"
for mode in valid missing ancestor-link file-link directory redirect oversize empty short size-change wrong-pin; do
  rm -f "$tmp/port" "$tmp/evidence.json"
  node tests/native-registry/fixture.cjs "$tmp" "$mode" "$credential" &
  pid=$!
  for i in $(seq 1 100); do [[ -f "$tmp/port" ]] && break; sleep .1; done
  test -f "$tmp/port"
  actual_pin=$pin
  if [[ "$mode" == wrong-pin ]]; then actual_pin="SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; fi
  "$JAVA_HOME/bin/java" -cp "$tmp:$JSCH_JAR" org.goodbuddy.test.registryreader.RegistryReadTest "$(cat "$tmp/port")" "$actual_pin" "$credential" "$mode" "$tmp/payload.json"
  wait "$pid"; pid=
  node - "$tmp/evidence.json" <<'JS'
const assert=require('node:assert/strict'),x=require(process.argv[2])
assert.equal(x.sessions,1)
assert.equal(x.auth,x.mode==='wrong-pin'?0:1)
assert.ok(!x.log.some(s=>s.includes('denied')))
assert.equal(x.opened,x.mode==='valid'?2:['short','size-change'].includes(x.mode)?1:0)
assert.equal(x.opened,x.closed)
console.log(JSON.stringify({mode:x.mode,sessions:x.sessions,auth:x.auth,opened:x.opened,closed:x.closed,reads:x.reads}))
JS
done

#!/usr/bin/env python3
"""Probe Android emulator QR image-backed camera input without changing app data.

This runner is intentionally independent from the product story runner. It starts
an AVD with ``-camera-back imagefile:...``, opens the installed app, enters the
Server scan screen, and records the observable scan state plus CameraX log hints.
It does not submit credentials, clear app data, or claim a QR callback unless the
app leaves the scan screen with a changed endpoint/pairing-code field.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

APP = "live.digiman.goodbuddy.mobile"
ACTIVITY = f"{APP}/.MainActivity"


def command(*args: str, check: bool = True) -> str:
    result = subprocess.run(args, text=True, capture_output=True)
    if check and result.returncode:
        raise RuntimeError(f"{' '.join(args)}\n{result.stdout}\n{result.stderr}")
    return result.stdout.strip()


def adb(adb_path: str, serial: str, *args: str, check: bool = True) -> str:
    return command(adb_path, "-s", serial, *args, check=check)


def dump(adb_path: str, serial: str, output: Path, label: str) -> dict:
    remote = f"/data/local/tmp/goodbuddy-qr-{label}.xml"
    adb(adb_path, serial, "shell", "uiautomator", "dump", remote, check=False)
    xml = adb(adb_path, serial, "shell", "cat", remote)
    (output / f"{label}.xml").write_text(xml + "\n")
    image = output / f"{label}.png"
    with image.open("wb") as handle:
        result = subprocess.run([adb_path, "-s", serial, "exec-out", "screencap", "-p"], stdout=handle, stderr=subprocess.PIPE)
    if result.returncode:
        raise RuntimeError(result.stderr.decode(errors="replace"))
    texts = re.findall(r'(?:(?:text)|(?:content-desc))="([^"]*)"', xml)
    return {
        "label": label,
        "texts": [text for text in texts if text],
        "xmlSha256": hashlib.sha256(xml.encode()).hexdigest(),
        "screenshotSha256": hashlib.sha256(image.read_bytes()).hexdigest(),
    }


def tap_text(adb_path: str, serial: str, xml_path: Path, value: str) -> bool:
    xml = xml_path.read_text()
    match = re.search(rf'<node[^>]*(?:text|content-desc)="{re.escape(value)}"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', xml)
    if not match:
        return False
    left, top, right, bottom = map(int, match.groups())
    adb(adb_path, serial, "shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--serial", required=True)
    parser.add_argument("--image", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--wait", type=float, default=3)
    args = parser.parse_args()
    started = time.monotonic()
    args.output.mkdir(parents=True, exist_ok=False)
    image_hash = hashlib.sha256(args.image.read_bytes()).hexdigest()
    steps = []

    devices = command(args.adb, "devices")
    if f"{args.serial}\tdevice" not in devices:
        raise RuntimeError(f"ADB serial is not authorized: {args.serial}\n{devices}")
    steps.append({"name": "adb-device", "passed": True})

    adb(args.adb, args.serial, "shell", "am", "force-stop", APP, check=False)
    adb(args.adb, args.serial, "shell", "am", "start", "-W", "-n", ACTIVITY)
    time.sleep(args.wait)
    initial = dump(args.adb, args.serial, args.output, "01-launch")
    server = tap_text(args.adb, args.serial, args.output / "01-launch.xml", "Server") or tap_text(args.adb, args.serial, args.output / "01-launch.xml", "连接组织 Server")
    steps.append({"name": "open-server-panel", "passed": server})
    time.sleep(1)
    panel = dump(args.adb, args.serial, args.output, "02-server-panel")
    scan = tap_text(args.adb, args.serial, args.output / "02-server-panel.xml", "扫描接入二维码")
    steps.append({"name": "enter-scan-screen", "passed": scan})
    time.sleep(args.wait)
    scanning = dump(args.adb, args.serial, args.output, "03-camera-scan")
    logcat = adb(args.adb, args.serial, "logcat", "-d", "-t", "500", check=False)
    (args.output / "camera.log").write_text(logcat + "\n")
    callback = any(value in scanning["texts"] for value in ("请确认 Server 地址并使用成员账号认证。", "二维码无效或已过期，请重新扫描。"))
    camera_errors = [line for line in logcat.splitlines() if re.search(r"No available camera|Expected camera missing|Invalid list returned", line)]
    steps.append({"name": "camera-preview-visible", "passed": "取消扫描" in scanning["texts"], "callbackObserved": callback, "cameraErrors": camera_errors})

    receipt = {
        "kind": "mobile-v1-01-android-qr-camera-probe-receipt",
        "version": 1,
        "feature": "V1-01",
        "story": "ADB emulator image-backed camera scan probe",
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "device": {"serial": args.serial, "package": APP},
        "input": {"image": str(args.image), "imageSha256": image_hash, "adbCameraMode": "-camera-back imagefile:<image>"},
        "steps": steps,
        "snapshots": [initial, panel, scanning],
        "result": "pass" if callback else ("candidate-machine-partial" if "取消扫描" in scanning["texts"] else "fail"),
        "dataPolicy": "non-destructive; no pm clear, credentials, pairing-code submission, or server mutation",
        "limitations": [
            "An emulator imagefile camera mode is not optical camera or physical-device evidence.",
            "A scan-screen callback is required before this runner reports QR decode success.",
            "CameraX lens availability and emulator rendering are recorded as environment evidence.",
        ],
    }
    (args.output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"output": str(args.output), "result": receipt["result"], "elapsedSeconds": round(time.monotonic() - started, 2)}, ensure_ascii=False, indent=2))
    return 0 if receipt["result"] == "pass" else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"android-v1-01-qr-camera-probe failed: {error}", file=sys.stderr)
        raise SystemExit(1)

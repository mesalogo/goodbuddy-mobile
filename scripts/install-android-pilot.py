#!/usr/bin/env python3
"""Install and verify a GoodBuddy Android pilot APK through the native installer.

This is the bounded, repeatable install action for the internal pilot. It may
click only explicit installer acknowledgement controls such as:
  - 已了解应用的风险检测结果
  - 继续安装
It never opens Android settings, enables unknown sources, enables a security
feature, clears data, or retries an uncertain install.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

PACKAGE = "live.digiman.goodbuddy.mobile"
ACTIVITY = f"{PACKAGE}/.MainActivity"
APPROVAL_LABELS = ("已了解应用的风险检测结果", "我已了解应用的风险检测结果")
CONTINUE_LABELS = ("继续安装", "安装", "确认安装")
NEVER_CLICK_LABELS = ("开启", "打开设置", "去设置", "超级守护")


def run(command: list[str], check: bool = True, timeout: float = 20) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(command, text=True, capture_output=True, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError(f"{' '.join(command)}\n{result.stdout}\n{result.stderr}")
    return result


def adb(adb_path: str, serial: str, *args: str, check: bool = True, timeout: float = 20) -> subprocess.CompletedProcess[str]:
    return run([adb_path, "-s", serial, *args], check=check, timeout=timeout)


def dump_ui(adb_path: str, serial: str) -> tuple[str, str]:
    remote = "/data/local/tmp/goodbuddy-install-ui.xml"
    adb(adb_path, serial, "shell", "uiautomator", "dump", remote, check=False)
    result = adb(adb_path, serial, "shell", "cat", remote, check=False)
    xml = result.stdout
    package = ""
    try:
        root = ET.fromstring(xml)
        package = root.attrib.get("package", "")
    except ET.ParseError:
        pass
    return xml, package


def nodes(xml: str) -> list[dict[str, str]]:
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return []
    return [dict(node.attrib) for node in root.iter("node")]


def bounds_center(value: str) -> tuple[int, int] | None:
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", value)
    if not match:
        return None
    left, top, right, bottom = map(int, match.groups())
    return (left + right) // 2, (top + bottom) // 2


def find_label(xml: str, labels: tuple[str, ...]) -> dict[str, str] | None:
    for node in nodes(xml):
        if node.get("text") in labels or node.get("content-desc") in labels:
            if node.get("enabled", "true") != "false":
                return node
    return None


def tap_node(adb_path: str, serial: str, node: dict[str, str]) -> str:
    center = bounds_center(node.get("bounds", ""))
    if center is None:
        raise RuntimeError("Installer control has no usable bounds")
    x, y = center
    adb(adb_path, serial, "shell", "input", "tap", str(x), str(y))
    return f"tap {node.get('text') or node.get('content-desc')} at {x},{y}"


def package_version(adb_path: str, serial: str) -> dict[str, str]:
    text = adb(adb_path, serial, "shell", "dumpsys", "package", PACKAGE).stdout
    code = re.search(r"versionCode=(\d+)", text)
    name = re.search(r"versionName=([^\s]+)", text)
    update = re.search(r"lastUpdateTime=([^\n]+)", text)
    if not code or not name:
        raise RuntimeError("Installed package version is not readable")
    return {"versionCode": code.group(1), "versionName": name.group(1), "lastUpdateTime": update.group(1).strip() if update else ""}


def installed_hash(adb_path: str, serial: str) -> str:
    path = adb(adb_path, serial, "shell", "pm", "path", PACKAGE).stdout.strip().removeprefix("package:").strip()
    if not path:
        raise RuntimeError("Installed APK path is not readable")
    value = adb(adb_path, serial, "shell", "sha256sum", path).stdout.strip().split()[0]
    if not re.fullmatch(r"[0-9a-f]{64}", value):
        raise RuntimeError("Installed APK hash is not readable")
    return value


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--serial", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=45)
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    apk = args.apk.resolve()
    if not apk.is_file():
        raise SystemExit(f"APK not found: {apk}")

    receipt: dict[str, object] = {
        "kind": "goodbuddy-android-pilot-install-receipt",
        "version": 1,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "device": {"serial": args.serial, "package": PACKAGE},
        "apk": {"path": str(apk), "sha256": hashlib.sha256(apk.read_bytes()).hexdigest()},
        "actions": [],
        "policy": {
            "dataCleared": False,
            "settingsChanged": False,
            "securityBypass": False,
            "automaticRetry": False,
        },
    }

    # The device must already be authorized; this action never authorizes it.
    devices = run([args.adb, "devices"], check=True).stdout
    if f"{args.serial}\tdevice" not in devices:
        receipt["result"] = "device-not-authorized"
        (output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
        raise SystemExit(f"ADB device is not authorized: {args.serial}")

    adb(args.adb, args.serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP", check=False)
    adb(args.adb, args.serial, "shell", "wm", "dismiss-keyguard", check=False)
    install = subprocess.Popen([args.adb, "-s", args.serial, "install", "-r", str(apk)], text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    deadline = time.monotonic() + args.timeout
    seen_installer = False
    while install.poll() is None and time.monotonic() < deadline:
        xml, package = dump_ui(args.adb, args.serial)
        # Some vivo PackageInstaller builds omit the package on the hierarchy
        # root. The explicit installer labels are still a safe discriminator.
        is_installer = package in {"com.android.packageinstaller", "com.android.permissioncontroller"} or bool(find_label(xml, CONTINUE_LABELS))
        if is_installer:
            seen_installer = True
            approval = find_label(xml, APPROVAL_LABELS)
            if approval:
                receipt["actions"].append(tap_node(args.adb, args.serial, approval))
                time.sleep(0.35)
                continue
            forbidden = find_label(xml, NEVER_CLICK_LABELS)
            if forbidden:
                receipt["installerWarning"] = "security-control-visible-not-touched"
            continue_button = find_label(xml, CONTINUE_LABELS)
            if continue_button:
                receipt["actions"].append(tap_node(args.adb, args.serial, continue_button))
                time.sleep(0.7)
                continue
        time.sleep(0.35)
    if install.poll() is None:
        # vivo may finish PackageInstaller successfully but keep the adb install
        # stream open. The installed package/hash are the authoritative result;
        # only accept that state when both match the requested APK.
        try:
            device_hash = installed_hash(args.adb, args.serial)
            if device_hash == receipt["apk"]["sha256"]:
                install.kill()
                install.wait()
                receipt["installerStream"] = "terminated-after-authoritative-package-readback"
            else:
                raise RuntimeError("hash mismatch")
        except Exception:
            install.kill()
            install.wait()
            receipt["result"] = "install-timeout-unknown"
            receipt["installerSeen"] = seen_installer
            (output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
            raise SystemExit("Installation did not return and authoritative package readback did not match; no retry was attempted.")

    install_output = install.stdout.read() if install.stdout else ""
    (output / "install.log").write_text(install_output)
    receipt["installOutput"] = install_output
    if install.returncode != 0:
        receipt["result"] = "installer-rejected-or-failed"
        receipt["installerSeen"] = seen_installer
        (output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
        raise SystemExit(f"Android installer failed: {install_output.strip()}")

    version = package_version(args.adb, args.serial)
    device_hash = installed_hash(args.adb, args.serial)
    receipt["installed"] = {**version, "sha256": device_hash}
    receipt["hashMatch"] = device_hash == receipt["apk"]["sha256"]
    if not receipt["hashMatch"]:
        receipt["result"] = "installed-hash-mismatch"
        (output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
        raise SystemExit("Installed APK hash does not match the requested APK")

    adb(args.adb, args.serial, "shell", "am", "force-stop", PACKAGE, check=False)
    adb(args.adb, args.serial, "shell", "am", "start", "-W", "-n", ACTIVITY)
    xml, _ = dump_ui(args.adb, args.serial)
    receipt["coldStart"] = {"goodbuddyVisible": any(node.get("text") == "GoodBuddy" for node in nodes(xml))}
    receipt["result"] = "pass" if receipt["coldStart"]["goodbuddyVisible"] else "installed-but-cold-start-unverified"
    (output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(receipt, ensure_ascii=False, indent=2))
    return 0 if receipt["result"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())

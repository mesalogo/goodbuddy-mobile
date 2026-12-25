#!/usr/bin/env python3
"""Run the non-destructive V1-01 Android continuation story.

This story deliberately starts from the device's existing state. It proves the
reopen/refresh/readback part of V1-01 without clearing local data or pretending
to prove optical QR scanning or first-use usability.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path


APP = "live.digiman.goodbuddy.mobile"
ACTIVITY = f"{APP}/.MainActivity"


def run(adb: str, serial: str | None, *args: str, check: bool = True) -> str:
    command = [adb]
    if serial:
        command += ["-s", serial]
    command += list(args)
    result = subprocess.run(command, text=True, capture_output=True)
    if check and result.returncode:
        raise RuntimeError(f"{' '.join(command)}\n{result.stdout}\n{result.stderr}")
    return result.stdout.strip()


def shell(adb: str, serial: str | None, command: str, check: bool = True) -> str:
    return run(adb, serial, "shell", command, check=check)


def snapshot(adb: str, serial: str | None, output: Path, label: str) -> dict:
    remote = f"/data/local/tmp/goodbuddy-v1-01-{label}.xml"
    shell(adb, serial, f"uiautomator dump {remote} >/dev/null")
    xml = shell(adb, serial, f"cat {remote}")
    (output / f"{label}.xml").write_text(xml + "\n")
    screenshot = output / f"{label}.png"
    command = [adb]
    if serial:
        command += ["-s", serial]
    command += ["exec-out", "screencap", "-p"]
    with screenshot.open("wb") as handle:
        result = subprocess.run(command, stdout=handle, stderr=subprocess.PIPE)
    if result.returncode:
        raise RuntimeError(result.stderr.decode(errors="replace"))
    root = ET.fromstring(xml)
    nodes = []
    for node in root.iter():
        text = node.attrib.get("text", "")
        desc = node.attrib.get("content-desc", "")
        resource = node.attrib.get("resource-id", "")
        if text or desc or resource:
            nodes.append({"text": text, "contentDescription": desc, "resourceId": resource, "bounds": node.attrib.get("bounds", "")})
    return {"label": label, "nodes": nodes, "xmlSha256": hashlib.sha256(xml.encode()).hexdigest(), "screenshotSha256": hashlib.sha256(screenshot.read_bytes()).hexdigest()}


def has_text(state: dict, value: str) -> bool:
    return any(node["text"] == value or node["contentDescription"] == value for node in state["nodes"])


def find_node(state: dict, *values: str) -> dict | None:
    for node in state["nodes"]:
        if node["text"] in values or node["contentDescription"] in values:
            if is_visible_bounds(node.get("bounds", "")):
                return node
    return None


def is_visible_bounds(bounds: str) -> bool:
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", bounds)
    if not match:
        return False
    left, top, right, bottom = map(int, match.groups())
    return right > left and bottom > top


def center(bounds: str) -> tuple[int, int]:
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", bounds)
    if not match:
        raise ValueError(f"Invalid bounds: {bounds}")
    left, top, right, bottom = map(int, match.groups())
    return ((left + right) // 2, (top + bottom) // 2)


def tap_node(adb: str, serial: str | None, state: dict, *values: str) -> None:
    node = find_node(state, *values)
    if not node:
        raise RuntimeError(f"Could not find UI node: {values}")
    x, y = center(node["bounds"])
    shell(adb, serial, f"input tap {x} {y}")


def scroll_for_node(adb: str, serial: str | None, output: Path, state: dict, *values: str) -> tuple[dict, list[dict]]:
    """Reveal a control in the scrollable Server panel before declaring it absent."""
    if find_node(state, *values):
        return state, []

    snapshots = []
    for index in range(3):
        # The Server panel occupies the right-hand scroll view on the landscape
        # device. Scroll upward in that pane, then read the tree again.
        shell(adb, serial, "input swipe 1800 930 1800 360 450")
        time.sleep(0.5)
        state = snapshot(adb, serial, output, f"02-server-scroll-{index + 1}")
        snapshots.append(state)
        if find_node(state, *values):
            break
    return state, snapshots


def package_info(adb: str, serial: str | None) -> str:
    return shell(adb, serial, f"dumpsys package {APP}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--serial")
    parser.add_argument("--output", required=True)
    parser.add_argument("--timeout", type=float, default=15)
    parser.add_argument("--no-launch", action="store_true", help="inspect the currently loaded app instead of restarting it")
    args = parser.parse_args()
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    started = time.monotonic()
    steps = []

    devices = run(args.adb, args.serial, "devices")
    if "\tdevice" not in devices:
        raise RuntimeError(f"No authorized Android device: {devices}")

    info = package_info(args.adb, args.serial)
    version_code = re.search(r"versionCode=(\d+)", info)
    version_name = re.search(r"versionName=([^\s]+)", info)
    if not version_code or not version_name:
        raise RuntimeError("Installed GoodBuddy package version was not readable")
    steps.append({"name": "installed-package", "versionCode": version_code.group(1), "versionName": version_name.group(1)})

    run(args.adb, args.serial, "shell", "wm", "dismiss-keyguard", check=False)
    if not args.no_launch:
        run(args.adb, args.serial, "shell", "am", "force-stop", APP)
        run(args.adb, args.serial, "shell", "am", "start", "-W", "-n", ACTIVITY)
    time.sleep(3)
    initial = snapshot(args.adb, args.serial, output, "01-cold-start")
    steps.append({"name": "cold-start", "foreground": has_text(initial, "GoodBuddy")})

    if has_text(initial, "扫描接入二维码") or has_text(initial, "手动连接组织"):
        steps.append({"name": "onboarding-visible", "passed": True, "mode": "unconnected-device"})
        receipt = {
            "kind": "mobile-v1-01-android-story-receipt",
            "version": 1,
            "feature": "V1-01",
            "story": "cold start unconnected device and expose enrollment entry points",
            "startedAt": datetime.now(timezone.utc).isoformat(),
            "device": {"serial": args.serial, "package": APP, "versionCode": version_code.group(1), "versionName": version_name.group(1)},
            "steps": steps,
            "snapshots": [initial],
            "dataPolicy": "non-destructive; no pm clear, no credential changes, no pairing-code submission",
            "result": "pass" if all(step.get("passed", True) for step in steps if step["name"] != "installed-package") else "partial",
            "limitations": ["This covers the unconnected enrollment surface only", "Does not prove optical QR scanning, authentication, Server readiness or first-use usability", "Does not change Server authorization"]
        }
        (output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({"output": str(output), "result": receipt["result"], "elapsedSeconds": round(time.monotonic() - started, 2)}, ensure_ascii=False, indent=2))
        return 0 if receipt["result"] == "pass" else 1

    if find_node(initial, "连接组织 Server", "Server"):
        tap_node(args.adb, args.serial, initial, "连接组织 Server", "Server")
        time.sleep(0.7)
    connected = snapshot(args.adb, args.serial, output, "02-server-panel")
    if find_node(connected, "当前组织与设置"):
        tap_node(args.adb, args.serial, connected, "当前组织与设置")
        connected = snapshot(args.adb, args.serial, output, "02-account")
    if not (has_text(connected, "连接组织") or has_text(connected, "账号与组织") or has_text(connected, "继续你的工作")):
        raise RuntimeError("Server connection panel did not open")
    steps.append({"name": "open-server-panel", "passed": True})

    if any("成员身份已确认" in node["text"] for node in connected["nodes"]):
        steps.append({"name": "member-ready-visible", "passed": True})
    elif has_text(connected, "等待管理员批准"):
        steps.append({"name": "member-pending-visible", "passed": True})
    elif has_text(connected, "设备已停用") or has_text(connected, "设备申请已拒绝"):
        steps.append({"name": "member-terminal-state-visible", "passed": True})
    else:
        raise RuntimeError("Server panel did not expose a recognized readiness state")

    connected_initial = connected
    connected, scroll_snapshots = scroll_for_node(args.adb, args.serial, output, connected, "刷新原设备状态")
    if scroll_snapshots:
        steps.append({"name": "scroll-server-panel", "passed": bool(find_node(connected, "刷新原设备状态") or has_text(connected, "成员身份已确认")), "attempts": len(scroll_snapshots)})
    refresh = find_node(connected, "刷新原设备状态")
    if refresh:
        tap_node(args.adb, args.serial, connected, "刷新原设备状态")
        time.sleep(1)
        refreshed = snapshot(args.adb, args.serial, output, "03-refresh-readback")
        if find_node(refreshed, "当前组织与设置"):
            tap_node(args.adb, args.serial, refreshed, "当前组织与设置")
            refreshed = snapshot(args.adb, args.serial, output, "04-refresh-account")
        steps.append({"name": "refresh-original-device-state", "passed": any("成员身份已确认" in node["text"] for node in refreshed["nodes"]) or has_text(refreshed, "等待管理员批准") or has_text(refreshed, "设备已停用") or has_text(refreshed, "设备申请已拒绝")})
    else:
        steps.append({"name": "refresh-original-device-state", "passed": False, "reason": "not available in current state"})

    receipt = {
        "kind": "mobile-v1-01-android-story-receipt",
        "version": 1,
        "feature": "V1-01",
        "story": "cold start existing connection, open Server, read readiness, refresh original device state",
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "device": {"serial": args.serial, "package": APP, "versionCode": version_code.group(1), "versionName": version_name.group(1)},
        "steps": steps,
        "snapshots": [initial, connected_initial, *scroll_snapshots] + ([refreshed] if "refreshed" in locals() else []),
        "dataPolicy": "non-destructive; no pm clear, no credential changes, no pairing-code submission",
        "result": "pass" if all(step.get("passed", True) for step in steps if step["name"] != "installed-package") else "partial",
        "limitations": ["Does not prove optical QR scanning or first-use usability", "Does not clear existing app state", "Does not change Server authorization"]
    }
    (output / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"output": str(output), "result": receipt["result"], "elapsedSeconds": round(time.monotonic() - started, 2)}, ensure_ascii=False, indent=2))
    return 0 if receipt["result"] == "pass" else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"android-v1-01-story failed: {error}", file=sys.stderr)
        raise SystemExit(1)

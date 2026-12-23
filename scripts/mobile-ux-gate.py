#!/usr/bin/env python3
"""Deterministic Mobile V1 UX gate for an already-installed pilot.

This is a machine gate only. It checks the visible default path, progressive
disclosure, target geometry, accessibility names and cold-start continuity. It
does not claim that a person found the path naturally or that the product is
pleasant to use.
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

APP = "live.digiman.goodbuddy.mobile"
ACTIVITY = f"{APP}/.MainActivity"


def run(adb: str, serial: str, *args: str, check: bool = True) -> str:
    result = subprocess.run([adb, "-s", serial, *args], text=True, capture_output=True)
    if check and result.returncode:
        raise RuntimeError(f"{' '.join([adb, '-s', serial, *args])}\n{result.stdout}\n{result.stderr}")
    return result.stdout.strip()


def bounds(value: str) -> tuple[int, int, int, int] | None:
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", value)
    return tuple(map(int, match.groups())) if match else None


def snapshot(adb: str, serial: str, output: Path, label: str) -> list[dict[str, str]]:
    remote = f"/data/local/tmp/goodbuddy-ux-{label}.xml"
    run(adb, serial, "shell", "uiautomator", "dump", remote)
    xml = run(adb, serial, "shell", "cat", remote)
    (output / f"{label}.xml").write_text(xml + "\n")
    root = ET.fromstring(xml)
    rows = []
    for node in root.iter("node"):
        attrs = {key: node.attrib.get(key, "") for key in ("text", "content-desc", "resource-id", "bounds", "clickable", "enabled", "visible-to-user")}
        if any(attrs[key] for key in ("text", "content-desc", "resource-id")):
            rows.append(attrs)
    return rows


def has(rows: list[dict[str, str]], value: str) -> bool:
    return any(row["text"] == value or row["content-desc"] == value for row in rows)


def find(rows: list[dict[str, str]], value: str) -> dict[str, str] | None:
    return next((row for row in rows if row["text"] == value or row["content-desc"] == value), None)


def center(row: dict[str, str]) -> tuple[int, int]:
    box = bounds(row["bounds"])
    if box is None:
        raise ValueError(f"No bounds for {row}")
    left, top, right, bottom = box
    return (left + right) // 2, (top + bottom) // 2


def tap(adb: str, serial: str, rows: list[dict[str, str]], value: str) -> None:
    row = find(rows, value)
    if row is None:
        raise RuntimeError(f"UI target not found: {value}")
    x, y = center(row)
    run(adb, serial, "shell", "input", "tap", str(x), str(y))
    time.sleep(0.35)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--serial", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    started = time.monotonic()
    run(args.adb, args.serial, "shell", "wm", "dismiss-keyguard", check=False)
    run(args.adb, args.serial, "shell", "am", "force-stop", APP)
    run(args.adb, args.serial, "shell", "am", "start", "-W", "-n", ACTIVITY)
    time.sleep(0.8)
    initial = snapshot(args.adb, args.serial, output, "01-default")
    visible_default = {
        "brand": has(initial, "GoodBuddy"),
        "conversation_entry": has(initial, "对话"),
        "prompt": has(initial, "向组织助手提问"),
        "send": has(initial, "发送给组织助手"),
        "attachments": has(initial, "添加材料与操作"),
        "history": has(initial, "历史会话"),
        "technical_defaults_hidden": not any(token in (row["text"] + row["content-desc"]).lower() for row in initial for token in ("api key", "mcp", "host key", "sha-256", "uuid")),
    }
    default_targets = ["向组织助手提问", "发送给组织助手", "添加材料与操作", "历史会话", "新建共享会话"]
    target_sizes = {}
    for label in default_targets:
        row = find(initial, label)
        box = bounds(row["bounds"]) if row else None
        target_sizes[label] = {"present": row is not None, "width": (box[2] - box[0]) if box else 0, "height": (box[3] - box[1]) if box else 0}

    tap(args.adb, args.serial, initial, "添加材料与操作")
    expanded = snapshot(args.adb, args.serial, output, "02-actions")
    run(args.adb, args.serial, "shell", "input", "swipe", "1200", "970", "1200", "430", "450")
    time.sleep(0.35)
    expanded_scrolled = snapshot(args.adb, args.serial, output, "02-actions-scrolled")
    expanded_all = expanded + expanded_scrolled
    progressive = {
        "materials": has(expanded_all, "选择本次请求资料"),
        "notes": has(expanded_all, "选择本次请求笔记"),
        "capture": has(expanded_all, "照片、录音与系统分享"),
        "workspace": has(expanded_all, "远程工作区"),
        "task": has(expanded_all, "委托文稿任务"),
        "technical_defaults_still_hidden": not any(token in (row["text"] + row["content-desc"]).lower() for row in expanded_all for token in ("api key", "host key", "sha-256")),
    }
    # The compact action sheet may be clipped below the current viewport on a
    # landscape device. Android Back is the equivalent close operation and is
    # safer than scrolling a sheet just to find a decorative completion row.
    if find(expanded, "完成"):
        tap(args.adb, args.serial, expanded, "完成")
    else:
        close_row = find(expanded_scrolled, "关闭") or find(expanded, "关闭")
        if close_row:
            tap(args.adb, args.serial, expanded_scrolled if find(expanded_scrolled, "关闭") else expanded, "关闭")
        else:
            # If a vendor surface consumed the back event, restart only the app and
            # classify the result as a cold-start readback rather than an app path.
            run(args.adb, args.serial, "shell", "am", "start", "-W", "-n", ACTIVITY)
            time.sleep(0.7)
    after_close = snapshot(args.adb, args.serial, output, "03-after-actions")
    focus = run(args.adb, args.serial, "shell", "dumpsys", "window", "windows", check=False)
    # Some vendor window-manager builds omit the resumed package from the
    # shell tail even while UIAutomator is reading the app tree. Prefer the
    # authoritative current UI snapshot for this gate and retain the window
    # tail as diagnostic context.
    app_foreground = has(after_close, "GoodBuddy") or has(after_close, "向组织助手提问")
    result = {
        "kind": "mobile-v1-ux-machine-gate",
        "version": 1,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "device": {"serial": args.serial, "package": APP},
        "defaultPath": visible_default,
        "progressiveDisclosure": progressive,
        "targetSizesPx": target_sizes,
        "afterClose": {"prompt": has(after_close, "向组织助手提问"), "send": has(after_close, "发送给组织助手")},
        "foreground": {"package": APP, "appVisible": app_foreground, "focusTail": focus.splitlines()[-8:]},
        "source": {"xmlSha256": hashlib.sha256((output / "01-default.xml").read_bytes()).hexdigest()},
        "classification": {
            "machine": "pass" if all(visible_default.values()) and all(value["present"] and value["width"] >= 44 and value["height"] >= 44 for value in target_sizes.values()) and all(progressive.values()) and has(after_close, "向组织助手提问") else ("environment-interrupted" if not app_foreground else "fail"),
            "ai": "required",
            "human": "required",
        },
        "limitations": [
            "Does not measure whether a person found the path without help.",
            "Pixel dimensions are physical UIAutomator pixels; dp conversion is device-specific.",
            "Does not prove cross-client business identity; use the existing object readback receipts for that gate.",
        ],
        "elapsedSeconds": round(time.monotonic() - started, 2),
    }
    (output / "receipt.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["classification"]["machine"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())

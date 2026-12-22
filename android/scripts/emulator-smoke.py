#!/usr/bin/env python3
"""Emulator smoke-test driver for the Pharmacy Scanner companion (synthetic data only).

Drives the real app UI on a booted emulator through adb + uiautomator:
  offline sample load -> quality hint -> on-device OCR -> pending queue ->
  export files -> pairing (expired / wrong / used / valid code) ->
  upload failure kept pending -> retry acknowledged -> revoked token ->
  re-pair with a fresh code -> upload acknowledged.

Requires: a booted emulator (android/scripts/start-emulator.sh), the debug APK
(./gradlew assembleDebug), and the local mock host
(android/tools/mock-host.mjs) running with:
  --port 8787 --code PAIR2026 --expired-code EXPIRED1 --used-code USED0001 \\
  --reject-uploads 1 --revoke-after-upload --out-dir /tmp/pharmacy-mock

Usage:
  python3 android/scripts/emulator-smoke.py --evidence-dir android/evidence \\
      --host http://10.0.2.2:8787 --code PAIR2026 --mock-state-url http://127.0.0.1:8787 \\
      [--skip-install] [--skip-quality] [--apk path]

The emulator reaches the host machine at 10.0.2.2; the mock state URL is read
from this Mac at 127.0.0.1. Emulator evidence is NOT real-phone evidence.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

PKG = "com.pharmacy.poc.scanner"
ACTIVITY = f"{PKG}/.MainActivity"
ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ADB = os.path.expanduser("~/Library/Android/sdk/platform-tools/adb")
DEFAULT_APK = ROOT / "android/app/build/outputs/apk/debug/app-debug.apk"


class Driver:
    def __init__(self, adb, evidence, logfile):
        self.adb = adb
        self.evidence = evidence
        self.logfile = logfile
        self.state = {"steps": [], "screenshots": []}

    def log(self, msg):
        line = f"[{time.strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        with open(self.logfile, "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def run(self, args, timeout=60, check=False, binary=False):
        proc = subprocess.run([self.adb] + args, capture_output=True, timeout=timeout)
        if check and proc.returncode != 0:
            raise RuntimeError(f"adb {' '.join(args)} failed ({proc.returncode}): {proc.stderr.decode(errors='replace')[:500]}")
        return proc

    def sh(self, command, timeout=60):
        return self.run(["shell", command], timeout=timeout)

    def ui(self):
        last = None
        for _ in range(14):
            r = self.run(["shell", "uiautomator", "dump", "/sdcard/window_dump.xml"], timeout=40)
            if r.returncode == 0 and b"dumped" in r.stdout.lower():
                out = self.run(["shell", "cat", "/sdcard/window_dump.xml"], timeout=30)
                text = out.stdout.decode("utf-8", errors="replace")
                if text.lstrip().startswith("<?xml"):
                    try:
                        root = ET.fromstring(text)
                    except ET.ParseError as e:
                        last = e
                        time.sleep(0.7)
                        continue
                    # The software-GPU API 37 emulator sometimes shows a
                    # "System UI isn't responding" ANR dialog during boot. Tap "Wait"
                    # (the app itself is unaffected) and continue.
                    texts = [n.attrib.get("text", "") for n in root.iter("node")]
                    if any("isn't responding" in t for t in texts):
                        waits = [n for n in root.iter("node") if n.attrib.get("text", "") == "Wait"]
                        if waits:
                            x, y = self.center(waits[0].attrib.get("bounds", ""))
                            self.log("dismissing System UI ANR dialog (Wait)")
                            self.run(["shell", "input", "tap", str(x), str(y)])
                            time.sleep(1.5)
                            continue
                    return root
            time.sleep(0.7)
        raise RuntimeError(f"could not dump UI hierarchy: {last}")

    def nodes(self):
        root = self.ui()
        out = []
        for n in root.iter("node"):
            a = n.attrib
            out.append({
                "text": a.get("text", ""),
                "hint": a.get("hint", ""),
                "cls": a.get("class", ""),
                "desc": a.get("content-desc", ""),
                "bounds": a.get("bounds", ""),
                "clickable": a.get("clickable", "false") == "true",
            })
        return out

    @staticmethod
    def center(bounds):
        nums = [int(x) for x in re.findall(r"-?\d+", bounds)]
        if len(nums) != 4:
            raise ValueError(f"bad bounds {bounds}")
        return (nums[0] + nums[2]) // 2, (nums[1] + nums[3]) // 2

    def screen_texts(self):
        return [n["text"] for n in self.nodes() if n["text"]]

    def find(self, needle, contains=True):
        hits = []
        for n in self.nodes():
            text = n["text"]
            if not text:
                continue
            if (needle in text) if contains else (text == needle):
                hits.append(n)
        return hits

    def tap_node(self, node):
        x, y = self.center(node["bounds"])
        self.run(["shell", "input", "tap", str(x), str(y)])
        time.sleep(0.8)

    def swipe(self, direction):
        if direction == "down":  # reveal content below
            self.run(["shell", "input", "swipe", "540", "1750", "540", "750", "350"])
        else:
            self.run(["shell", "input", "swipe", "540", "800", "540", "1800", "350"])
        time.sleep(0.6)

    def scroll_to(self, needle, direction="down", max_swipes=12):
        for _ in range(max_swipes + 1):
            hits = self.find(needle)
            if hits:
                return hits[0]
            self.swipe(direction)
        raise RuntimeError(f"text not found after scrolling {direction}: {needle!r}; visible={self.screen_texts()[:20]}")

    def tap(self, needle, contains=True, scroll=True, direction="down", timeout=25):
        deadline = time.time() + timeout
        while time.time() < deadline:
            hits = self.find(needle, contains=contains)
            if hits:
                # TextViews (e.g. "then tap Pair device.") can contain the same words
                # as a button; only clickable nodes are real targets.
                clickable = [h for h in hits if h["clickable"]]
                self.tap_node((clickable or hits)[0])
                return
            if scroll:
                try:
                    node = self.scroll_to_any(needle)
                    self.tap_node(node)
                    return
                except RuntimeError:
                    pass
            time.sleep(0.4)
        raise RuntimeError(f"could not tap {needle!r}; visible={self.screen_texts()[:25]}")

    def wait_text(self, needle, contains=True, timeout=60, scroll=False, direction="down"):
        deadline = time.time() + timeout
        while time.time() < deadline:
            hits = self.find(needle, contains=contains)
            if hits:
                return hits[0]["text"]
            if scroll:
                self.swipe(direction)
                continue
            time.sleep(0.6)
        raise RuntimeError(f"timed out waiting for {needle!r}; visible={self.screen_texts()[:25]}")

    def scroll_to_any(self, needle, max_swipes=10):
        """Find a text node starting from the current scroll position, scrolling either way."""
        hits = self.find(needle)
        if hits:
            return hits[0]
        for _ in range(max_swipes):
            self.swipe("up")
            hits = self.find(needle)
            if hits:
                return hits[0]
        for _ in range(max_swipes * 2):
            self.swipe("down")
            hits = self.find(needle)
            if hits:
                return hits[0]
        raise RuntimeError(f"text not found in either scroll direction: {needle!r}; visible={self.screen_texts()[:20]}")

    def logcat_lines(self):
        r = self.run(["logcat", "-d", "-s", "PharmacyScanner:*"], timeout=30)
        return r.stdout.decode("utf-8", errors="replace").splitlines()

    def log_len(self):
        return len(self.logcat_lines())

    def wait_log(self, needle, timeout=90, since=0, count=1, label=None):
        """Wait until a PharmacyScanner log line (after index `since`) contains needle."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            lines = self.logcat_lines()[since:]
            hits = [ln for ln in lines if needle in ln]
            if len(hits) >= count:
                return hits[count - 1]
            time.sleep(0.6)
        raise RuntimeError(f"timed out waiting for app log {needle!r} (label={label}); recent={self.logcat_lines()[-8:]}")

    def status_text(self):
        """Read the top status TextView (scrolls to the top, then returns any text containing markers)."""
        try:
            self.scroll_to_any("Pharmacy Invoice Scanner")
        except RuntimeError:
            pass
        texts = self.screen_texts()
        return texts

    def keyboard_shown(self):
        r = self.run(["shell", "dumpsys", "input_method"], timeout=20)
        return b"mInputShown=true" in r.stdout

    def hide_keyboard(self):
        if self.keyboard_shown():
            self.run(["shell", "input", "keyevent", "4"])
            time.sleep(0.7)

    def edit_nodes(self):
        return [n for n in self.nodes() if "EditText" in n["cls"]]

    def focus_edit(self, index):
        for _ in range(10):
            edits = self.edit_nodes()
            if len(edits) > index:
                self.tap_node(edits[index])
                return
            self.swipe("down")
        raise RuntimeError(f"EditText #{index} not visible")

    def type_into_edit(self, index, value, clear=True):
        self.focus_edit(index)
        if clear:
            self.run(["shell", "input", "keyevent", "123"])  # MOVE_END
            self.run(["shell", "input", "keyevent"] + ["67"] * 24)  # DEL x24
            time.sleep(0.3)
        self.run(["shell", "input", "text", value])
        time.sleep(0.5)
        self.hide_keyboard()
        time.sleep(0.4)

    def shot(self, name):
        data = subprocess.run([self.adb, "exec-out", "screencap", "-p"], capture_output=True, timeout=60).stdout
        if not data.startswith(b"\x89PNG"):
            raise RuntimeError(f"screencap failed for {name}: {data[:80]!r}")
        path = self.evidence / name
        path.write_bytes(data)
        self.state["screenshots"].append(name)
        self.log(f"screenshot {name} ({len(data)} bytes)")

    def logcat(self, outfile):
        r = self.run(["logcat", "-d", "-s", "PharmacyScanner:*"], timeout=30)
        (self.evidence / outfile).write_bytes(r.stdout)
        self.log(f"logcat saved: {outfile} ({len(r.stdout)} bytes)")

    def pull(self, remote, dest):
        dest = Path(dest)
        if dest.exists():
            shutil.rmtree(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        r = self.run(["pull", remote, str(dest)], timeout=60)
        if r.returncode != 0:
            raise RuntimeError(f"adb pull {remote} failed: {r.stderr.decode(errors='replace')[:300]}")
        self.log(f"pulled {remote} -> {dest}")

    def run_as(self, args, timeout=30):
        return self.run(["exec-out", "run-as", PKG] + list(args), timeout=timeout).stdout.decode("utf-8", errors="replace")

    def local_http_json(self, url, method="GET"):
        req = urllib.request.Request(url, method=method)
        with urllib.request.urlopen(req, timeout=10) as res:
            return json.loads(res.read().decode())


def step(d, msg):
    d.log(f"STEP {msg}")
    d.state["steps"].append(msg)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--adb", default=DEFAULT_ADB)
    ap.add_argument("--apk", default=str(DEFAULT_APK))
    ap.add_argument("--evidence-dir", default=str(ROOT / "android/evidence"))
    ap.add_argument("--host", default="http://10.0.2.2:18787", help="host URL as typed on the phone (emulator -> 10.0.2.2)")
    ap.add_argument("--mock-state-url", default="http://127.0.0.1:18787")
    ap.add_argument("--code", default="PAIR2026")
    ap.add_argument("--expired-code", default="EXPIRED1")
    ap.add_argument("--wrong-code", default="WRONG999")
    ap.add_argument("--used-code", default="USED0001")
    ap.add_argument("--skip-install", action="store_true")
    ap.add_argument("--skip-quality", action="store_true")
    ap.add_argument("--skip-revoked", action="store_true")
    ap.add_argument("--skip-cancel", action="store_true")
    args = ap.parse_args()

    ev = Path(args.evidence_dir)
    ev.mkdir(parents=True, exist_ok=True)
    logfile = ev / "emulator-run.log"
    if logfile.exists():
        logfile.unlink()
    d = Driver(args.adb, ev, logfile)
    run_state = {"startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "host": args.host}
    try:
        step(d, "reset app data, install (optional), launch")
        d.run(["shell", "am", "force-stop", PKG])
        d.run(["shell", "pm", "clear", PKG], timeout=60)
        if not args.skip_install:
            d.run(["install", "-r", args.apk], timeout=240, check=True)
        d.run(["logcat", "-c"])
        d.run(["shell", "am", "start", "-W", "-n", ACTIVITY], timeout=90, check=True)
        d.wait_text("Pharmacy Invoice Scanner", timeout=60)
        d.wait_text("Load sample", timeout=60)

        step(d, "enable airplane mode (offline proof) and check WAN unreachable")
        d.run(["shell", "cmd", "connectivity", "airplane-mode", "enable"])
        time.sleep(2)
        d.run(["shell", "svc", "wifi", "disable"])
        d.run(["shell", "svc", "data", "disable"])
        time.sleep(1.5)
        airplane = d.sh("settings get global airplane_mode_on").stdout.decode().strip()
        ping = d.run(["shell", "ping -c 1 -W 2 8.8.8.8"], timeout=20)
        ping_txt = (ping.stdout + ping.stderr).decode("utf-8", errors="replace").strip()
        offline_proof = (
            f"time: {time.strftime('%Y-%m-%dT%H:%M:%S%z')}\n"
            f"adb shell settings get global airplane_mode_on -> {airplane}\n"
            f"adb shell ping -c 1 -W 2 8.8.8.8 -> exit={ping.returncode}\n{ping_txt}\n"
        )
        (ev / "offline-proof.txt").write_text(offline_proof, encoding="utf-8")
        d.log(f"airplane_mode_on={airplane}; ping exit={ping.returncode}; output={ping_txt[:180]!r}")
        if airplane != "1":
            raise RuntimeError("airplane mode is not ON; refusing to claim offline evidence")

        step(d, "load synthetic sample invoice and read quality hint")
        d.tap("Load sample")
        quality_text = d.wait_text("Quality looks usable", timeout=60)
        d.shot("01-sample-quality.png")
        run_state["sampleQuality"] = quality_text

        step(d, "run bundled on-device OCR while offline (airplane mode)")
        mark = d.log_len()
        d.tap("Run OCR on-device")
        d.wait_log("OCR_OK", timeout=180, since=mark)
        rows_text = d.wait_text("Scan ID:", timeout=40, scroll=True)
        m = re.search(r"Scan ID:\s*([0-9a-f-]{36})", rows_text)
        if not m:
            raise RuntimeError("could not read scanId from result panel")
        scan1 = m.group(1)
        run_state["scan1"] = scan1
        run_state["offlineOcrLogLine"] = d.wait_log("OCR_OK", timeout=5, since=mark)
        d.shot("02-ocr-result.png")
        d.swipe("down")
        time.sleep(0.6)
        d.shot("03-ocr-rows.png")
        (ev / "scan1-result-panel.txt").write_text(rows_text, encoding="utf-8")

        step(d, "verify pending queue contains the scan")
        pending_text = d.wait_text("Pending scans (1)", timeout=40, scroll=True)
        (ev / "pending-queue.txt").write_text(pending_text, encoding="utf-8")
        d.shot("04-pending-queue.png")

        step(d, "save export files (USB/file fallback)")
        mark = d.log_len()
        d.tap("Save export files (pending)")
        d.wait_log("EXPORT_OK count=1", timeout=60, since=mark)
        exports_dir = ev / "exports"
        d.pull(f"/sdcard/Android/data/{PKG}/files/exports", exports_dir)
        exported = sorted(p.name for p in exports_dir.iterdir()) if exports_dir.exists() else []
        run_state["exportedFiles"] = exported
        d.log(f"exported files: {exported}")
        d.shot("05-export-saved.png")

        step(d, "enable LAN again for pairing/upload")
        d.run(["shell", "cmd", "connectivity", "airplane-mode", "disable"])
        d.run(["shell", "svc", "wifi", "enable"])
        d.run(["shell", "svc", "data", "enable"])
        time.sleep(3)
        ping2 = d.run(["shell", "ping -c 1 -W 2 10.0.2.2"], timeout=20)
        (ev / "lan-reachable.txt").write_text(
            f"ping 10.0.2.2 -> exit={ping2.returncode}\n{(ping2.stdout + ping2.stderr).decode(errors='replace')}",
            encoding="utf-8",
        )

        step(d, "pairing error handling: expired, wrong, used codes")
        d.scroll_to_any("8-character pairing code")
        d.type_into_edit(0, args.host)
        for code, expected, label, logcode in [
            (args.expired_code, "Pairing code has expired", "expired-code", "PAIRING_CODE_EXPIRED"),
            (args.wrong_code, "Pairing code is not valid", "wrong-code", "PAIRING_CODE_INVALID"),
            (args.used_code, "That pairing code was already used", "used-code", "PAIRING_CODE_USED"),
        ]:
            d.type_into_edit(1, code)
            mark = d.log_len()
            d.tap("Pair device")
            d.wait_log(f"PAIR_FAIL code={logcode}", timeout=40, since=mark)
            msg = d.wait_text(expected, timeout=20)
            d.log(f"pairing {label}: {msg}")
            (ev / f"pairing-{label}.txt").write_text(msg + "\n", encoding="utf-8")
        d.shot("06-pairing-errors.png")

        step(d, "pair with valid single-use code")
        d.type_into_edit(1, args.code)
        mark = d.log_len()
        d.tap("Pair device")
        d.wait_log("PAIR_OK", timeout=40, since=mark)
        paired_msg = d.wait_text("Paired with", timeout=30)
        (ev / "pairing-valid.txt").write_text(paired_msg + "\n", encoding="utf-8")
        d.shot("07-paired.png")

        step(d, "capture app-private files/pending before upload")
        before = d.run_as(["ls", "files/pending"])
        (ev / "pending-before-upload.txt").write_text(before, encoding="utf-8")
        d.log(f"run-as files/pending: {before.strip()!r}")

        step(d, "upload attempt 1: mock returns 503 -> scan kept pending")
        mark = d.log_len()
        d.tap("Upload pending scans")
        fail_line = d.wait_log("UPLOAD_DONE ok=0 failed=1", timeout=90, since=mark)
        (ev / "upload-failed.txt").write_text(fail_line + "\n", encoding="utf-8")
        d.wait_text("Pending scans (1)", timeout=30, scroll=True)
        d.shot("08-upload-failed-kept-pending.png")
        pending_after_fail = d.run_as(["cat", f"files/pending/{scan1}/meta.json"])
        (ev / "pending-meta-after-failure.json").write_text(pending_after_fail, encoding="utf-8")

        step(d, "retry upload -> host acknowledges, scan removed from pending")
        mark = d.log_len()
        d.tap("Upload pending scans")
        ok_line = d.wait_log("UPLOAD_DONE ok=1 failed=0", timeout=90, since=mark)
        (ev / "upload-acknowledged.txt").write_text(ok_line + "\n", encoding="utf-8")
        d.wait_text("No pending scans", timeout=30, scroll=True)
        d.shot("09-upload-acknowledged.png")
        pending_after_ok = d.run_as(["ls", "files/pending"])
        (ev / "pending-after-upload.txt").write_text(pending_after_ok, encoding="utf-8")
        state1 = d.local_http_json(args.mock_state_url + "/__mock/state")
        (ev / "mock-state-after-retry.json").write_text(json.dumps(state1, indent=2) + "\n", encoding="utf-8")
        received_ids = [s["scanId"] for s in state1.get("scans", [])]
        run_state["mockScansAfterRetry"] = received_ids
        d.log(f"mock received scans: {received_ids}")
        if scan1 not in received_ids:
            raise RuntimeError("mock host has not received scan1 after retry")

        if not args.skip_revoked:
            step(d, "revoked-token flow: device auto-revoked after first upload; scan again, upload -> 401, pairing cleared, scan kept")
            d.tap("Load sample", scroll=True)  # scroll_to_any finds the top
            d.wait_text("Quality looks usable", timeout=60)
            mark = d.log_len()
            d.tap("Run OCR on-device")
            d.wait_log("OCR_OK", timeout=180, since=mark)
            rows2 = d.wait_text("Scan ID:", timeout=40, scroll=True)
            m2 = re.search(r"Scan ID:\s*([0-9a-f-]{36})", rows2)
            if not m2:
                raise RuntimeError("could not read second scanId")
            scan2 = m2.group(1)
            run_state["scan2"] = scan2
            d.log(f"second scanId: {scan2}")
            d.tap("Upload pending scans", scroll=True)
            revoke_line = d.wait_log("UPLOAD_DONE ok=0 failed=1 stoppedEarly=true", timeout=90, since=mark)
            (ev / "upload-revoked.txt").write_text(revoke_line + "\n", encoding="utf-8")
            d.wait_log("PAIRING_CLEARED", timeout=20, since=mark)
            not_paired = d.wait_text("Not paired", timeout=20, scroll=True)
            d.log(f"pairing cleared: {not_paired}")
            d.shot("10-revoked-token-kept-pending.png")
            pending_after_revoke = d.run_as(["ls", "files/pending"])
            (ev / "pending-after-revoke.txt").write_text(pending_after_revoke, encoding="utf-8")

            step(d, "re-pair with fresh code from mock and retry scan2")
            new_code = d.local_http_json(args.mock_state_url + "/__mock/new-code", method="POST")["code"]
            d.log(f"new pairing code from mock: {new_code}")
            d.scroll_to_any("8-character pairing code")
            d.type_into_edit(1, new_code)
            mark = d.log_len()
            d.tap("Pair device")
            d.wait_log("PAIR_OK", timeout=40, since=mark)
            d.wait_text("Paired with", timeout=30)
            mark = d.log_len()
            d.tap("Upload pending scans")
            ok2 = d.wait_log("UPLOAD_DONE ok=1 failed=0", timeout=90, since=mark)
            (ev / "upload-after-repair.txt").write_text(ok2 + "\n", encoding="utf-8")
            d.wait_text("No pending scans", timeout=30, scroll=True)
            d.shot("11-repaired-upload-acknowledged.png")
            state2 = d.local_http_json(args.mock_state_url + "/__mock/state")
            (ev / "mock-state-final.json").write_text(json.dumps(state2, indent=2) + "\n", encoding="utf-8")
            ids2 = [s["scanId"] for s in state2.get("scans", [])]
            run_state["mockScansFinal"] = ids2
            d.log(f"mock received scans final: {ids2}")
            if scan2 not in ids2:
                raise RuntimeError("mock host has not received scan2 after re-pair")
            pending_final = d.run_as(["ls", "files/pending"])
            (ev / "pending-final.txt").write_text(pending_final, encoding="utf-8")
            d.log(f"final pending dir entries: {pending_final.strip()!r}")

        if not args.skip_cancel:
            step(d, "cancel-OCR best effort: run OCR then tap Cancel OCR")
            d.tap("Load sample", scroll=True)
            d.wait_text("Quality looks usable", timeout=60)
            mark = d.log_len()
            pending_cancel_before = d.run_as(["ls", "files/pending"]).strip()
            ocr_node = d.find("Run OCR on-device")[0]
            bx1, by1, bx2, by2 = [int(v) for v in re.findall(r"-?\d+", ocr_node["bounds"])]
            d.tap_node(ocr_node)
            # uiautomator dump waits for UI idle and the indeterminate progress bar keeps
            # the UI busy, so find the Cancel button by coordinate: while OCR runs the
            # Cancel button appears in the right half of the same two-button row.
            time.sleep(0.45)
            d.run(["shell", "input", "tap", str(bx1 + int((bx2 - bx1) * 0.75)), str((by1 + by2) // 2)])
            try:
                line = d.wait_log("OCR_CANCELLED", timeout=20, since=mark)
                d.log(f"cancel result: {line}")
                time.sleep(1.2)
                pending_cancel_after = d.run_as(["ls", "files/pending"]).strip()
                status = next((t for t in d.status_text() if "cancelled" in t.lower() or "OCR complete" in t), "")
                (ev / "ocr-cancelled.txt").write_text(
                    f"{line}\n{status}\npending before: {pending_cancel_before!r}\npending after: {pending_cancel_after!r}\n",
                    encoding="utf-8",
                )
                d.shot("12-ocr-cancelled.png")
                run_state["cancel"] = {"log": line, "status": status, "pendingUnchanged": pending_cancel_before == pending_cancel_after}
                d.log(f"cancel verified; pending unchanged={pending_cancel_before == pending_cancel_after}")
            except RuntimeError as e:
                d.log(f"cancel tapped but OCR_CANCELLED not logged (OCR may have completed first): {e}")
                run_state["cancel"] = "not-observed"

        if not args.skip_quality:
            step(d, "quality guidance: degraded synthetic test assets via debug-only intent extra")
            for asset, expect, name in [
                ("invoice_blur.png", "may be blurry", "13-quality-blur.png"),
                ("invoice_glare.png", "Washed-out contrast", "14-quality-glare.png"),
            ]:
                d.run(["shell", "am", "force-stop", PKG])
                d.run(["shell", "am", "start", "-W", "-n", ACTIVITY, "--es", "debugSample", asset], timeout=90)
                d.wait_text("Load sample", timeout=60)
                d.tap("Load sample")
                msg = d.wait_text(expect, timeout=60)
                text = d.wait_text("Heuristics:", timeout=10)
                d.shot(name)
                (ev / f"quality-{asset.replace('.png', '')}.txt").write_text(text + "\n", encoding="utf-8")
                d.log(f"quality guidance for {asset}: {text.splitlines()[0]}")
                run_state[f"quality_{asset}"] = text
                if asset == "invoice_blur.png":
                    mark = d.log_len()
                    d.tap("Run OCR on-device")
                    d.wait_log("OCR_OK", timeout=180, since=mark)
                    top_texts = d.status_text()
                    status = next((t for t in top_texts if "very little text" in t or "OCR complete" in t), "")
                    d.log(f"blur OCR status: {status[:200]}")
                    (ev / "blur-ocr-status.txt").write_text(status + "\n", encoding="utf-8")
                    run_state["blurOcrStatus"] = status

        step(d, "collect logcat and finish")
        time.sleep(1)
        d.logcat("logcat-main.txt")
        d.run(["shell", "cmd", "connectivity", "airplane-mode", "disable"])
        d.run(["shell", "svc", "wifi", "enable"])
        d.run(["shell", "svc", "data", "enable"])
        run_state["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        (ev / "run-state.json").write_text(json.dumps(run_state, indent=2) + "\n", encoding="utf-8")
        d.log("SMOKE PASS")
    except Exception as exc:
        d.log(f"SMOKE FAIL: {exc}")
        try:
            d.shot("error-state.png")
            d.logcat("logcat-error.txt")
        except Exception:
            pass
        (ev / "run-state.json").write_text(json.dumps(run_state, indent=2) + "\n", encoding="utf-8")
        raise

if __name__ == "__main__":
    main()

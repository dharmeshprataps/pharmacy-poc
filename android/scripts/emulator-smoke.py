#!/usr/bin/env python3
"""Emulator smoke-test driver for the owner-directed Pharmacy Scanner UX (task-50).

Drives the real app UI on a booted emulator through adb + uiautomator and saves
real screenshots for the screen manifest (synthetic invoice only, local mock host):
  capture start -> photo clear -> blur/glare guidance -> trim -> reading ->
  awaiting verification -> what was read -> USB fallback -> pairing errors ->
  paired/connected -> send failure (needs attention) -> rescan while queued ->
  revoked token -> re-pair -> sent (desktop review) -> diagnostics ->
  camera permission denial + gallery/sample fallback.

Requires: a booted emulator (android/scripts/start-emulator.sh), the debug APK
(./gradlew assembleDebug), and the local mock host
(android/tools/mock-host.mjs) running with:
  --port 18787 --code PAIR2026 --expired-code EXPIRED1 --used-code USED0001 \\
  --reject-uploads 1 --revoke-after-upload --out-dir /tmp/pharmacy-mock \\
  --store-name "Shree Medical Store, Pune"

Usage:
  python3 android/scripts/emulator-smoke.py --evidence-dir android/evidence \\
      --host http://10.0.2.2:18787 --mock-state-url http://127.0.0.1:18787 \\
      [--skip-install] [--apk path]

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
        """Scroll to the top and return visible screen texts."""
        try:
            self.scroll_to_any("Scan supplier invoice")
        except RuntimeError:
            pass
        return self.screen_texts()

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
    ap.add_argument("--host", default="http://10.0.2.2:18787", help="store computer address as typed on the phone")
    ap.add_argument("--mock-state-url", default="http://127.0.0.1:18787")
    ap.add_argument("--code", default="PAIR2026")
    ap.add_argument("--expired-code", default="EXPIRED1")
    ap.add_argument("--wrong-code", default="WRONG999")
    ap.add_argument("--used-code", default="USED0001")
    ap.add_argument("--skip-install", action="store_true")
    args = ap.parse_args()

    ev = Path(args.evidence_dir)
    ev.mkdir(parents=True, exist_ok=True)
    logfile = ev / "emulator-run.log"
    if logfile.exists():
        logfile.unlink()
    d = Driver(args.adb, ev, logfile)
    run_state = {"startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "host": args.host, "mode": "emulator + synthetic invoice + mock host"}
    started = time.time()

    def step(msg):
        d.log(f"STEP {msg}")
        run_state.setdefault("steps", []).append(msg)

    def launch(extra=None):
        d.run(["shell", "am", "force-stop", PKG])
        cmd = ["shell", "am", "start", "-W", "-n", ACTIVITY]
        if extra:
            cmd += extra
        d.run(cmd, timeout=90, check=True)

    def top():
        d.scroll_to_any("Scan supplier invoice")
        for _ in range(3):  # make sure the header is not half-scrolled out of frame
            d.swipe("up")
        time.sleep(0.4)

    def save_texts(name):
        texts = [t for t in d.screen_texts() if t.strip()]
        (ev / name).write_text("\n\n".join(texts) + "\n", encoding="utf-8")
        return texts

    try:
        # ------------------------------------------------------------------ clean install + launch
        step("reset app data, install (optional), launch scanner")
        d.run(["shell", "am", "force-stop", PKG])
        d.run(["shell", "pm", "clear", PKG], timeout=60)
        if not args.skip_install:
            d.run(["install", "-r", args.apk], timeout=240, check=True)
        d.run(["logcat", "-c"])
        launch()
        d.wait_text("Scan supplier invoice", timeout=60)
        d.wait_text("Take photo", timeout=60)
        d.shot("ux-01-capture.png")
        run_state["captureStep"] = d.wait_text("Step 1 of 4", timeout=10)
        d.log("capture start screen captured")

        # ------------------------------------------------------------------ quality guidance (degraded test assets)
        step("quality guidance: bundled blur and glare assets via debug-only --es debugSample")
        for asset, expect, name, txt in [
            ("invoice_blur.png", "Photo is blurry", "ux-03-quality-blur.png", "quality-blur.txt"),
            ("invoice_glare.png", "Glare detected", "ux-04-quality-glare.png", "quality-glare.txt"),
        ]:
            launch(["--es", "debugSample", asset])
            d.wait_text("Sample invoice", timeout=60)
            d.tap("Sample invoice")
            d.wait_text(expect, timeout=60)
            if asset == "invoice_blur.png":
                d.wait_text("Glare detected", timeout=15)
            top()
            d.shot(name)
            texts = save_texts(txt)
            run_state["quality_" + asset] = [t for t in texts if "Photo is blurry" in t or "Glare detected" in t or "Photo looks clear" in t or "Hold the phone" in t or "Avoid direct" in t]
            d.log(f"quality guidance {asset}: {run_state['quality_' + asset]}")
        # Back to the normal bundled sample for the main flow.
        launch()
        d.wait_text("Take photo", timeout=60)

        # ------------------------------------------------------------------ offline proof + clear photo + trim
        step("enable airplane mode (offline proof) and check WAN unreachable")
        d.run(["shell", "cmd", "connectivity", "airplane-mode", "enable"])
        time.sleep(2)
        d.run(["shell", "svc", "wifi", "disable"])
        d.run(["shell", "svc", "data", "disable"])
        time.sleep(1.5)
        airplane = d.sh("settings get global airplane_mode_on").stdout.decode().strip()
        ping = d.run(["shell", "ping -c 1 -W 2 8.8.8.8"], timeout=20)
        ping_txt = (ping.stdout + ping.stderr).decode("utf-8", errors="replace").strip()
        (ev / "offline-proof.txt").write_text(
            f"time: {time.strftime('%Y-%m-%dT%H:%M:%S%z')}\n"
            f"adb shell settings get global airplane_mode_on -> {airplane}\n"
            f"adb shell ping -c 1 -W 2 8.8.8.8 -> exit={ping.returncode}\n{ping_txt}\n",
            encoding="utf-8",
        )
        d.log(f"airplane_mode_on={airplane}; ping exit={ping.returncode}; output={ping_txt[:120]!r}")
        if airplane != "1":
            raise RuntimeError("airplane mode is not ON; refusing to claim offline evidence")

        step("sample photo -> clear guidance -> trim edges -> reset edits")
        d.tap("Sample invoice")
        d.wait_text("Photo looks clear — ready to read.", timeout=60)
        top()
        d.shot("ux-02-photo-clear.png")
        run_state["photoClear"] = d.wait_text("Photo looks clear — ready to read.", timeout=10)
        d.tap("Trim edges")
        d.wait_text("Empty edges trimmed", timeout=40, scroll=True, direction="up")
        top()
        d.shot("ux-05-photo-edited.png")
        save_texts("photo-edited.txt")
        d.tap("Reset edits")
        d.wait_text("Photo looks clear — ready to read.", timeout=60)
        d.log("trim + reset edits OK")

        # ------------------------------------------------------------------ read on-device (offline)
        step("read invoice text on-device while offline; capture progress then result")
        mark = d.log_len()
        # Tap the read button without tap_node's 0.8s settle delay so the in-progress
        # state (Step 3/4, progress bar, Cancel) is still on screen for the capture
        # (OCR takes under a second on this emulator).
        read_node = d.find("Read invoice text")[0]
        rx, ry = d.center(read_node["bounds"])
        d.run(["shell", "input", "tap", str(rx), str(ry)])
        time.sleep(0.22)
        d.shot("ux-06-reading.png")
        try:
            run_state["readingStep"] = d.find("Step 3 of 4")[0]["text"] if d.find("Step 3 of 4") else ""
        except Exception:
            run_state["readingStep"] = ""
        ocr_line = d.wait_log("OCR_OK", timeout=180, since=mark)
        run_state["offlineOcrLog"] = ocr_line
        import re as _re
        m = _re.search(r"OCR_OK scanId=([0-9a-f-]{36}) rows=(\d+) lines=(\d+) jpeg=(\d+)B json=(\d+)B", ocr_line)
        if not m:
            raise RuntimeError("could not parse OCR_OK log: " + ocr_line)
        scan1 = m.group(1)
        run_state["scan1"] = {"scanId": scan1, "rows": int(m.group(2)), "lines": int(m.group(3)), "jpegBytes": int(m.group(4)), "jsonBytes": int(m.group(5))}
        d.wait_text("Invoice read — awaiting verification", timeout=40, scroll=True)
        run_state["awaitingTitle"] = "Invoice read — awaiting verification"
        d.scroll_to_any("Read result")
        d.shot("ux-07-awaiting-verification.png")
        save_texts("awaiting-verification.txt")

        step("optional 'See what was read' preview (rows are review candidates, not final)")
        d.tap("See what was read")
        d.wait_text("Hide what was read", timeout=20)
        d.scroll_to_any("Read result")
        d.shot("ux-08-what-was-read.png")
        save_texts("what-was-read.txt")
        d.tap("Hide what was read")
        d.wait_text("See what was read", timeout=20)

        # ------------------------------------------------------------------ USB / local file fallback
        step("save a copy on this phone (local-file fallback) and capture the USB instructions")
        mark = d.log_len()
        d.tap("Save copies on this phone")
        d.wait_log("EXPORT_OK count=1", timeout=60, since=mark)
        exports_dir = ev / "exports"
        d.pull(f"/sdcard/Android/data/{PKG}/files/exports", exports_dir)
        run_state["exportedFiles"] = sorted(p.name for p in exports_dir.iterdir()) if exports_dir.exists() else []
        d.scroll_to_any("No connection? Save a copy for USB")
        d.shot("ux-09-usb-fallback.png")
        save_texts("usb-fallback.txt")
        run_state["usbFallbackText"] = [t for t in d.screen_texts() if "Save a copy for USB" in t or "Copy saved" in t or "USB stick" in t]

        # ------------------------------------------------------------------ LAN on + pairing errors
        step("enable local Wi-Fi again for pairing/upload")
        d.run(["shell", "cmd", "connectivity", "airplane-mode", "disable"])
        d.run(["shell", "svc", "wifi", "enable"])
        d.run(["shell", "svc", "data", "enable"])
        time.sleep(3)

        step("pairing error messages: expired, wrong, used codes")
        d.scroll_to_any("Pairing code from the computer")
        d.type_into_edit(1, args.host)
        for code, expected, label, logcode in [
            (args.expired_code, "That code has expired", "expired-code", "PAIRING_CODE_EXPIRED"),
            (args.wrong_code, "Check the 8 characters", "wrong-code", "PAIRING_CODE_INVALID"),
            (args.used_code, "That code has already been used", "used-code", "PAIRING_CODE_USED"),
        ]:
            d.type_into_edit(0, code)
            mark = d.log_len()
            d.tap("Pair phone")
            d.wait_log(f"PAIR_FAIL code={logcode}", timeout=40, since=mark)
            msg = d.wait_text(expected, timeout=25)
            d.log(f"pairing {label}: {msg}")
            (ev / f"pairing-{label}.txt").write_text(msg + "\n", encoding="utf-8")
            if label == "expired-code":
                d.scroll_to_any("That code has expired")
                d.shot("ux-10-pairing-error.png")
        save_texts("pairing-errors.txt")

        step("pair with a valid single-use code -> connected with shop + device name")
        d.type_into_edit(0, args.code)
        mark = d.log_len()
        d.tap("Pair phone")
        d.wait_log("PAIR_OK", timeout=40, since=mark)
        shop_line = d.wait_text("Connected to Shree Medical Store", timeout=30, scroll=True)
        d.scroll_to_any("Send to the store computer")
        d.shot("ux-11-paired-connected.png")
        save_texts("paired-connected.txt")
        run_state["pairedHeadline"] = shop_line
        run_state["pairedDetail"] = [t for t in d.screen_texts() if "Paired as" in t]

        step("send attempt 1: mock returns 503 -> needs attention, invoice kept on this phone")
        mark = d.log_len()
        d.tap("Send invoice now")
        fail_line = d.wait_log("UPLOAD_DONE ok=0 failed=1", timeout=90, since=mark)
        (ev / "upload-failed.txt").write_text(fail_line + "\n", encoding="utf-8")
        d.wait_text("Needs attention — 1 invoice still saved on this phone", timeout=30, scroll=True)
        d.scroll_to_any("Send to the store computer")
        d.shot("ux-12-send-failed.png")
        save_texts("send-failed.txt")
        pending_meta = d.run_as(["cat", f"files/pending/{scan1}/meta.json"])
        (ev / "pending-meta-after-failure.json").write_text(pending_meta, encoding="utf-8")
        run_state["pendingAfterFailure"] = pending_meta

        step("rescan while the failed invoice stays queued -> 2 invoices on this phone")
        top()
        d.tap("Sample invoice")
        d.wait_text("Photo looks clear — ready to read.", timeout=60)
        mark = d.log_len()
        d.tap("Read invoice text")
        ocr2_line = d.wait_log("OCR_OK", timeout=180, since=mark)
        m2 = _re.search(r"OCR_OK scanId=([0-9a-f-]{36}) rows=(\d+) lines=(\d+)", ocr2_line)
        if not m2:
            raise RuntimeError("could not parse second OCR_OK log")
        scan2 = m2.group(1)
        run_state["scan2"] = {"scanId": scan2, "rows": int(m2.group(2)), "lines": int(m2.group(3))}
        d.wait_text("Needs attention — 1 invoice still saved on this phone", timeout=40, scroll=True)
        texts = save_texts("rescan-two-queued.txt")
        run_state["rescanTexts"] = [t for t in texts if "invoices" in t or "Invoice from" in t or "Needs attention" in t or "Send 2" in t]
        d.scroll_to_any("Send 2 invoices now")
        d.shot("ux-13-rescan-two-queued.png")

        step("retry: scan1 accepted (mock auto-revokes), scan2 rejected 401 -> pairing cleared, scan2 needs attention")
        mark = d.log_len()
        d.tap("Send 2 invoices now")
        mixed_line = d.wait_log("UPLOAD_DONE ok=1 failed=1", timeout=120, since=mark)
        (ev / "upload-revoked.txt").write_text(mixed_line + "\n", encoding="utf-8")
        d.wait_text("Needs attention — pair the computer again", timeout=40, scroll=True)
        d.scroll_to_any("Needs attention — pair the computer again")
        d.shot("ux-14-revoked-needs-attention.png")
        save_texts("revoked-needs-attention.txt")
        run_state["afterRevoked"] = [t for t in d.screen_texts() if "Needs attention" in t or "Pair phone" in t or "invoice" in t.lower()][:8]

        step("re-pair with a fresh code from the mock and send the kept invoice -> sent for desktop review")
        new_code = d.local_http_json(args.mock_state_url + "/__mock/new-code", method="POST")["code"]
        d.log(f"new pairing code from mock: {new_code}")
        d.scroll_to_any("Pairing code from the computer")
        d.type_into_edit(0, new_code)
        mark = d.log_len()
        d.tap("Pair phone")
        d.wait_log("PAIR_OK", timeout=40, since=mark)
        d.wait_text("Connected to Shree Medical Store", timeout=30, scroll=True)
        mark = d.log_len()
        d.tap("Send invoice now")
        ok_line = d.wait_log("UPLOAD_DONE ok=1 failed=0", timeout=90, since=mark)
        (ev / "upload-acknowledged.txt").write_text(ok_line + "\n", encoding="utf-8")
        d.wait_text("Sent — received for desktop review", timeout=40, scroll=True)
        d.scroll_to_any("Sent — received for desktop review")
        d.shot("ux-15-sent-desktop-review.png")
        save_texts("sent-desktop-review.txt")
        state1 = d.local_http_json(args.mock_state_url + "/__mock/state")
        (ev / "mock-state-final.json").write_text(json.dumps(state1, indent=2) + "\n", encoding="utf-8")
        run_state["mockScans"] = [s["scanId"] for s in state1.get("scans", [])]
        pending_final = d.run_as(["ls", "files/pending"])
        (ev / "pending-final.txt").write_text(pending_final, encoding="utf-8")
        if scan2 not in run_state["mockScans"]:
            raise RuntimeError("mock host has not received scan2 after re-pair")

        # ------------------------------------------------------------------ diagnostics (collapsed by default)
        step("diagnostic details toggle: raw IDs/heuristics hidden until requested")
        top()
        hidden_diag = d.find("Scan ID:")
        run_state["diagnosticsHiddenByDefault"] = len(hidden_diag) == 0
        d.tap("Diagnostic details (support)")
        d.wait_text("Hide diagnostic details", timeout=20)
        d.scroll_to_any("Photo check: blur")
        d.shot("ux-17-diagnostics.png")
        save_texts("diagnostics.txt")
        d.log("diagnostics hidden by default: " + str(run_state["diagnosticsHiddenByDefault"]))
        d.tap("Hide diagnostic details")
        d.wait_text("Diagnostic details (support)", timeout=20)

        # ------------------------------------------------------------------ camera permission denial + fallback
        step("camera permission denial -> plain notice + gallery/sample fallback")
        d.run(["shell", "pm", "revoke", PKG, "android.permission.CAMERA"], timeout=30)
        launch()
        d.wait_text("Take photo", timeout=60)
        d.tap("Take photo")
        denied = False
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                nodes = d.nodes()
            except RuntimeError:
                time.sleep(0.5)
                continue
            hit = None
            for n in nodes:
                t = n["text"].strip()
                if t in ("Don’t allow", "Don't allow", "DENY", "Deny", "Don’t allow", "Don't allow"):
                    hit = n
                    break
            if hit is not None:
                d.tap_node(hit)
                denied = True
                break
            time.sleep(0.5)
        d.log(f"permission dialog deny tapped: {denied}")
        msg = d.wait_text("Choose a photo from the gallery instead", timeout=30)
        top()
        d.shot("ux-16-camera-denied.png")
        save_texts("camera-denied.txt")
        run_state["cameraDenied"] = {"denyTapped": denied, "message": msg}
        # gallery picker fallback opens, then sample fallback still works
        d.tap("Choose photo")
        picker = False
        deadline = time.time() + 20
        while time.time() < deadline:
            texts = d.screen_texts()
            if any(t in ("Recent", "Downloads", "Open from", "All files", "Images") or "Recent" in t for t in texts):
                picker = True
                break
            time.sleep(0.6)
        run_state["galleryPickerOpened"] = picker
        d.log(f"gallery picker opened after camera denial: {picker}")
        d.run(["shell", "input", "keyevent", "4"])
        time.sleep(1.5)
        d.wait_text("Take photo", timeout=30)
        d.tap("Sample invoice")
        d.wait_text("Photo looks clear — ready to read.", timeout=60)
        run_state["sampleFallbackAfterDenial"] = True
        d.log("sample fallback after camera denial OK")

        # ------------------------------------------------------------------ cancel reading (best effort)
        step("cancel reading: plain notice, nothing saved, queued/sent state unchanged")
        pending_before_cancel = d.run_as(["ls", "files/pending"]).strip()
        read_node = d.find("Read invoice text")[0]
        rx, ry = d.center(read_node["bounds"])
        mark = d.log_len()
        d.run(["shell", "input", "tap", str(rx), str(ry)])
        time.sleep(0.15)
        # Cancel is the right half of the same two-button row.
        d.run(["shell", "input", "tap", "810", str(ry)])
        cancel_ok = False
        try:
            d.wait_log("OCR_CANCELLED", timeout=15, since=mark)
            cancel_ok = True
        except RuntimeError:
            d.log("cancel tap did not beat OCR; OCR may have completed")
        time.sleep(1.2)
        pending_after_cancel = d.run_as(["ls", "files/pending"]).strip()
        top()
        d.shot("ux-18-ocr-cancelled.png")
        texts = save_texts("ocr-cancelled.txt")
        run_state["cancel"] = {
            "cancelled": cancel_ok,
            "statusTexts": [t for t in texts if "cancelled" in t.lower() or "Reading the invoice" in t][:4],
            "pendingBefore": pending_before_cancel,
            "pendingAfter": pending_after_cancel,
        }
        d.log(f"cancel verified={cancel_ok}; pending before={pending_before_cancel!r} after={pending_after_cancel!r}")

        # ------------------------------------------------------------------ finish
        step("collect logcat and restore connectivity state")
        time.sleep(1)
        d.logcat("logcat-main.txt")
        d.run(["shell", "cmd", "connectivity", "airplane-mode", "disable"])
        d.run(["shell", "svc", "wifi", "enable"])
        d.run(["shell", "svc", "data", "enable"])
        run_state["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        run_state["screenshots"] = d.state["screenshots"]
        run_state["wallSeconds"] = round(time.time() - started, 1)
        (ev / "run-state.json").write_text(json.dumps(run_state, indent=2) + "\n", encoding="utf-8")
        d.log("SMOKE PASS")
    except Exception as exc:
        d.log(f"SMOKE FAIL: {exc}")
        try:
            d.shot("error-state.png")
            d.logcat("logcat-error.txt")
        except Exception:
            pass
        run_state["screenshots"] = d.state["screenshots"]
        (ev / "run-state.json").write_text(json.dumps(run_state, indent=2) + "\n", encoding="utf-8")
        raise


if __name__ == "__main__":
    main()

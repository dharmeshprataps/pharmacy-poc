# Windows testing environment and host resource decision

## Current decision (user direction, 22 Dec 2026)

**Use GitHub Actions Windows x64 runners as the default Windows test environment. Keep the local UTM VM stopped unless Dharmesh explicitly requests a specific interactive Windows test.**

The Windows 11 ARM guest was successfully installed and reached its desktop with UTM Guest Tools. However, running the 6 GiB guest on the 16 GB Apple M4 Mac alongside development caused severe host memory/swap pressure. Internal free space fell to approximately 5.5 GiB during setup. The user subsequently reported the Mac unexpectedly restarted while the VM was in use. The exact crash cause has not been established. After restart, the host showed approximately 36 GiB free and no running UTM/QEMU processes. This makes concurrent local VM use unsuitable for normal agent rounds.

This is an environment availability decision and does not reduce the pharmacy application's Windows, offline, low-end hardware, printing or Android acceptance criteria. The VM is retained as a fallback. Do not start, resume, install updates in, auto-start, or provision more local VMs during DSH rounds. Do not delete or move the existing disk image. Use the standard project blocker/evidence process for hardware-only acceptance items when no suitable device is available, and continue independent implementation and automated tests.

## Test strategy

| Environment | Use | Evidence limits |
| --- | --- | --- |
| macOS host + DSH | Implement TypeScript/React/SQLite code, run unit/integration tests and local browser UI, capture required screenshots | macOS logic/UI evidence only |
| GitHub Actions Windows x64 (`windows-latest`) | Restore dependencies with Node 24, typecheck, Vitest, Vite/server build and start/probe the local server | Automated Windows x64 compatibility; runner resources differ from shop PC |
| GitHub Actions Windows x64 benchmark (`windows-benchmark.yml`) | Small `ci` SYS-10 fixture + real Playwright Chromium process tree, env guards, JSON/MD artifacts; regression ceilings only | Repeatable Windows regression signal; **not** 4 GB/HDD/125% target-PC acceptance (manual, owner-witnessed; see `docs/validation/benchmark-sys10.md`) |
| Windows x64 CI extension | Build portable zip on a suitable build runner, verify hashes, transfer artifact to Windows runner, extract/run `verify-windows.ps1`, test per-user install/uninstall and data preservation in an isolated temporary user/data directory, exercise browser flows where supported | Proposed work within SYS-09/SYS-03 and relevant UI issues; include actual test outputs and commit SHA; installer and offline conclusions only for scenarios actually executed |
| Existing Windows ARM VM | Only user-requested interactive tests, if host is stable and DeepSeek or other heavy work is stopped | ARM runtime/x64 emulation, not representative Intel 4 GB HDD performance; currently out of routine service |
| Physical Windows x64 shop-class PC | 4 GB RAM/HDD measurements, offline installation, local printer/scanner, power-loss recovery and real user workflows | Mandatory hardware/field acceptance gates |
| Physical budget Android phone | Capture printed invoices, offline ML Kit recognition, pairing/hotspot/USB transfer, review and latency | Mandatory real-device and photo accuracy measurements |

Existing workflow: [Windows build and test](https://github.com/dharmeshprataps/pharmacy-poc/actions/workflows/windows-ci.yml). Known passing Windows run on `main`: [51132906168](https://github.com/dharmeshprataps/pharmacy-poc/actions/runs/51132906168). Check the exact current PR head's run, rather than treating older green results as coverage for new commits. Use `gh run list --workflow windows-ci.yml` and `gh run view <run-id> --json conclusion,jobs,url`. Preserve the repository's required checks and head-bound review, screenshot and merge gate.

SYS-10 benchmark regression workflow: [Windows SYS-10 benchmark regression](https://github.com/dharmeshprataps/pharmacy-poc/actions/workflows/windows-benchmark.yml) runs the small `ci` profile on `windows-latest` with generous regression ceilings and uploads the sanitized JSON/MD/manifest/log artifacts. Use `gh run list --workflow windows-benchmark.yml` and `gh run view <run-id> --json conclusion,jobs,url` on the exact PR head. It is **not** target-PC acceptance: the 4 GB x64/HDD Windows PC with background load, 125% scaling and owner-witnessed timings remains PENDING for #80. Method, budgets, measured Mac/host results, the Round-2 memory-optimisation before/after (steady 663.4→552.0 MB, imports/OCR 799→721 MB, report-phase server peak 1,411.9→830.9 MB on the same Mac), the Round-3 import/OCR follow-up (imports/OCR 721.0→656.3 MB, import server 320.7→262.1 MB, import 5.24 s→1.08 s; residual +56.3 MB; target still PENDING) and the hardware checklist: `docs/validation/benchmark-sys10.md`.

For an on-demand run on a branch that contains the workflow:

```bash
gh workflow run windows-ci.yml --repo dharmeshprataps/pharmacy-poc --ref <branch>
gh run list --repo dharmeshprataps/pharmacy-poc --workflow windows-ci.yml --limit 5
```

GitHub-hosted CI may need internet to restore/build dependencies. Runtime offline acceptance must use a separately prepared package (bundled runtime, local assets, synthetic data) and test with WAN unavailable. Use `packaging/windows/README.md` for the package commands: `node scripts/build-windows.mjs`, `node scripts/verify-package.mjs`, then on a Windows target execute the shipped `verify-windows.ps1` and installer/launcher checks. Do not run the demo reset against an existing store. Collect reproducible logs, test counts, screenshots, environment specs and issue IDs.

## Existing VM inventory (fallback, currently stopped)

| Property | Value |
| --- | --- |
| Host | Dharmesh's Apple M4 Mac, 16 GB total RAM |
| Virtualization app | `/Applications/UTM.app`, version 5.0.9 |
| Virtual machine | Pharmacy Windows 11 ARM |
| Bundle | `/Volumes/One Touch/Pharmacy-POC-VM/Pharmacy Windows 11 ARM.utm` |
| VM disk | 96 GiB dynamically expanding QCOW2, approximately 20 GiB allocated after installation |
| Config | 6144 MiB RAM, 2 virtual CPU cores, ARM64 |
| Guest | Windows 11 Pro ARM64, UTM Guest Tools installed, stable display driver |
| Test identity | Local `pharmacytest` account, passwordless at owner's explicit direction for isolated synthetic-data testing |
| Guest status | Windows desktop previously observed; no pharmacy app, test runtime or peripheral validation was established inside it |
| Other status | Windows activation deferred; optional updates pending. Default English (US) locale/keyboard during setup. Use relevant locale configuration during India-specific test cases. |
| Safety | Synthetic or de-identified data only. Keep private, no public ports, no shared patient files, no credential storage in repo, no remote access configured. |

### Access only when explicitly requested

1. Ask the conductor/user to confirm an interactive run, which issue is being tested, and host availability. Stop competing heavy workloads if the owner approves. The earlier restart is a real resource incident; do not silently proceed after memory pressure or low storage is observed.
2. Confirm One Touch is mounted and the bundle exists. Do not use a copied inner disk file alone.
3. The owner can open UTM from Applications and select **Pharmacy Windows 11 ARM**, or open the bundle in Finder when the external drive is mounted. To activate/open the bundle on the Mac **only after explicit user approval**, the documented local entry point is:

   ```bash
   open -a UTM '/Volumes/One Touch/Pharmacy-POC-VM/Pharmacy Windows 11 ARM.utm'
   ```

   Select Run in UTM only if the owner has approved that session. UTM's GUI worked during installation. `utmctl list` was attempted but did not return a usable result, so automatic CLI control is unverified. No SSH/RDP automation or host-to-guest credential scheme is set up.
4. If a retry is approved, use the stopped-VM settings to consider decreasing allocation to **4 GiB** RAM while retaining 2 cores. This is a suggested lower-resource experiment, not a verified fix. Confirm the change and available resources before starting. If it destabilizes the host again, stop and continue with CI/physical hardware.
5. Sign in as the isolated test user, use only synthetic fixtures, install/run the verified package, perform agreed checks, record exact architecture (Windows ARM), memory, disk, app artifact hash and commit. For offline flows, prepare artifacts before disconnecting WAN. Do not expose the PC or share the user's host directories.
6. Shut down normally from Windows once the approved test ends (not force power-off during updates or writes). UTM's mouse capture can be released with Control+Option. Keep One Touch connected while the guest is active. Confirm UTM no longer runs the guest before ejecting the drive.

## Outstanding hardware evidence

The prior VM boot is environmental setup evidence only. It is **not** evidence that the pharmacy software installed, printed, survived a crash, ran offline, or met performance targets on a real Windows device. Maintain the existing issue definitions of done:

- SYS-03 [#73](https://github.com/dharmeshprataps/pharmacy-poc/issues/73): offline full workflow, restart, no WAN dependency.
- SYS-09 [#79](https://github.com/dharmeshprataps/pharmacy-poc/issues/79): self-contained supported Windows installer/first run and clean-device proof.
- SYS-10 [#80](https://github.com/dharmeshprataps/pharmacy-poc/issues/80): 4 GB x64/HDD benchmark with actual machine specs.
- SYS-12 [#82](https://github.com/dharmeshprataps/pharmacy-poc/issues/82): physical receipt/A4 print and scanner recovery.
- SYS-13 [#83](https://github.com/dharmeshprataps/pharmacy-poc/issues/83): actual or carefully labeled simulated interruption/recovery evidence against synthetic app data. The Mac restart during VM setup is not an app recovery test.
- PUR-10/11/12 [#43](https://github.com/dharmeshprataps/pharmacy-poc/issues/43), [#44](https://github.com/dharmeshprataps/pharmacy-poc/issues/44), [#45](https://github.com/dharmeshprataps/pharmacy-poc/issues/45): actual phone capture, offline OCR and authenticated local transfer to desktop.

Do not require the local VM for unrelated code tasks and do not mark hardware requirements complete from CI alone. The conductor should surface outstanding target-hardware evidence in the audit and user report.

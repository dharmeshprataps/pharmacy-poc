package com.pharmacy.poc.scanner;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

/**
 * App-private storage for the offline pending-scan queue and the pairing
 * credentials.
 *
 * Pending scans live in files/pending/<scanId>/ (package.json + image.jpg +
 * meta.json). They are written immediately after OCR so an unavailable PC or
 * an app restart does not lose a scan. A scan is removed from pending only
 * after the host acknowledges POST /api/ocr/scans.
 *
 * Pairing credentials live in the app-private SharedPreferences file
 * (MODE_PRIVATE, allowBackup=false, excluded from data extraction). The token
 * is never written to logs, package JSON or exports.
 */
public final class ScanStore {
    private static final String PREFS = "pharmacy_scanner_prefs";
    private static final String KEY_HOST = "host_url";
    private static final String KEY_DEVICE_ID = "device_id";
    private static final String KEY_TOKEN = "token";
    private static final String KEY_DEVICE_NAME = "device_name";
    private static final String KEY_STORE_NAME = "store_name";

    public static final class PendingItem {
        public final String scanId;
        public final String capturedAt;
        public final String status;
        public final String lastError;
        public final int attempts;
        public final long savedAt;
        public final long sizeBytes;

        PendingItem(String scanId, String capturedAt, String status, String lastError, int attempts, long savedAt, long sizeBytes) {
            this.scanId = scanId;
            this.capturedAt = capturedAt;
            this.status = status;
            this.lastError = lastError;
            this.attempts = attempts;
            this.savedAt = savedAt;
            this.sizeBytes = sizeBytes;
        }
    }

    public static final class ExportResult {
        public final int count;
        public final String directory;

        ExportResult(int count, String directory) {
            this.count = count;
            this.directory = directory;
        }
    }

    /** One line from files/acknowledged.log: a scan the store computer has acknowledged. */
    public static final class RecentAck {
        public final String scanId;
        public final String acknowledgedAt;
        public final String hostStatus;
        public final String hostUrl;

        RecentAck(String scanId, String acknowledgedAt, String hostStatus, String hostUrl) {
            this.scanId = scanId;
            this.acknowledgedAt = acknowledgedAt;
            this.hostStatus = hostStatus;
            this.hostUrl = hostUrl;
        }
    }

    private final Context context;
    private final File pendingDir;
    private final File exportsDir;
    private final File ackLog;
    private final SharedPreferences prefs;

    public ScanStore(Context context) {
        this.context = context.getApplicationContext();
        this.pendingDir = new File(this.context.getFilesDir(), "pending");
        if (!pendingDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            pendingDir.mkdirs();
        }
        File ext = this.context.getExternalFilesDir(null);
        this.exportsDir = new File(ext != null ? ext : this.context.getFilesDir(), "exports");
        this.ackLog = new File(this.context.getFilesDir(), "acknowledged.log");
        this.prefs = this.context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // ------------------------------------------------------------------ pending queue

    private File scanDir(String scanId) {
        return new File(pendingDir, scanId);
    }

    private static void writeAtomic(File target, byte[] data) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        File tmp = new File(target.getParentFile(), target.getName() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(data);
            out.flush();
            out.getFD().sync();
        }
        if (target.exists() && !target.delete()) {
            // Best effort; rename below may still replace on some filesystems.
        }
        if (!tmp.renameTo(target)) {
            throw new IOException("Could not move " + tmp.getName() + " into place");
        }
    }

    private static byte[] readAll(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private static String isoNow() {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f.format(new Date());
    }

    /** Persist a freshly OCR'd scan: package JSON (with embedded JPEG) + separate JPEG + metadata. */
    public synchronized void savePending(String scanId, String packageJson, byte[] jpeg, String capturedAt) throws IOException {
        File dir = scanDir(scanId);
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("Could not create pending scan folder");
        }
        writeAtomic(new File(dir, "package.json"), packageJson.getBytes(StandardCharsets.UTF_8));
        writeAtomic(new File(dir, "image.jpg"), jpeg);
        JSONObject meta = new JSONObject();
        try {
            meta.put("scanId", scanId);
            meta.put("capturedAt", capturedAt);
            meta.put("savedAt", System.currentTimeMillis());
            meta.put("status", "pending");
            meta.put("attempts", 0);
            meta.put("lastError", "");
        } catch (JSONException e) {
            throw new IOException("Could not build pending metadata", e);
        }
        writeAtomic(new File(dir, "meta.json"), meta.toString().getBytes(StandardCharsets.UTF_8));
    }

    public synchronized List<PendingItem> listPending() {
        List<PendingItem> items = new ArrayList<>();
        File[] dirs = pendingDir.listFiles();
        if (dirs == null) {
            return items;
        }
        for (File dir : dirs) {
            if (!dir.isDirectory()) {
                continue;
            }
            String scanId = dir.getName();
            JSONObject meta = new JSONObject();
            File metaFile = new File(dir, "meta.json");
            if (metaFile.isFile()) {
                try {
                    meta = new JSONObject(new String(readAll(metaFile), StandardCharsets.UTF_8));
                } catch (IOException | JSONException ignored) {
                    // Fall back to directory metadata below.
                }
            }
            long pkgSize = new File(dir, "package.json").length();
            items.add(new PendingItem(
                    scanId,
                    meta.optString("capturedAt", ""),
                    meta.optString("status", "pending"),
                    meta.optString("lastError", ""),
                    meta.optInt("attempts", 0),
                    meta.optLong("savedAt", dir.lastModified()),
                    pkgSize));
        }
        Collections.sort(items, new Comparator<PendingItem>() {
            @Override
            public int compare(PendingItem a, PendingItem b) {
                return Long.compare(b.savedAt, a.savedAt);
            }
        });
        return items;
    }

    public synchronized void updatePendingState(String scanId, int attempts, String lastError, String status) {
        File dir = scanDir(scanId);
        File metaFile = new File(dir, "meta.json");
        JSONObject meta = new JSONObject();
        try {
            if (metaFile.isFile()) {
                meta = new JSONObject(new String(readAll(metaFile), StandardCharsets.UTF_8));
            }
            meta.put("scanId", scanId);
            meta.put("attempts", attempts);
            meta.put("lastError", lastError == null ? "" : lastError);
            meta.put("status", status == null ? "pending" : status);
            meta.put("lastAttemptAt", isoNow());
            writeAtomic(metaFile, meta.toString().getBytes(StandardCharsets.UTF_8));
        } catch (IOException | JSONException ignored) {
            // Queue state is advisory; the scan itself stays pending.
        }
    }

    public synchronized String readPendingPackage(String scanId) throws IOException {
        return new String(readAll(new File(scanDir(scanId), "package.json")), StandardCharsets.UTF_8);
    }

    public synchronized void writePendingPackage(String scanId, String packageJson) throws IOException {
        writeAtomic(new File(scanDir(scanId), "package.json"), packageJson.getBytes(StandardCharsets.UTF_8));
    }

    public synchronized byte[] readPendingImage(String scanId) throws IOException {
        return readAll(new File(scanDir(scanId), "image.jpg"));
    }

    /** Remove a scan from pending after the host acknowledged it and append an audit line. */
    public synchronized void acknowledge(String scanId, String hostStatus, String hostUrl) {
        File dir = scanDir(scanId);
        deleteRecursively(dir);
        String line = isoNow() + "\t" + scanId + "\t" + (hostStatus == null ? "" : hostStatus) + "\t" + (hostUrl == null ? "" : hostUrl) + "\n";
        try (FileOutputStream out = new FileOutputStream(ackLog, true)) {
            out.write(line.getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {
            // The scan is acknowledged on the host; the local log is best-effort.
        }
    }

    /** Most recent host acknowledgements (newest first) for the "sent" state on screen. */
    public synchronized List<RecentAck> listRecentAcknowledged(int limit) {
        List<RecentAck> out = new ArrayList<>();
        if (!ackLog.isFile()) {
            return out;
        }
        try {
            String text = new String(readAll(ackLog), StandardCharsets.UTF_8);
            String[] lines = text.split("\r?\n");
            for (int i = lines.length - 1; i >= 0 && out.size() < limit; i--) {
                String line = lines[i].trim();
                if (line.isEmpty()) {
                    continue;
                }
                String[] parts = line.split("\t", -1);
                if (parts.length < 2 || parts[0].isEmpty() || parts[1].isEmpty()) {
                    continue;
                }
                out.add(new RecentAck(parts[1], parts[0], parts.length > 2 ? parts[2] : "", parts.length > 3 ? parts[3] : ""));
            }
        } catch (IOException ignored) {
            // History is only for display; pending state is authoritative.
        }
        return out;
    }

    public synchronized void deletePending(String scanId) {
        deleteRecursively(scanDir(scanId));
    }

    public synchronized void clearPending() {
        File[] dirs = pendingDir.listFiles();
        if (dirs != null) {
            for (File dir : dirs) {
                deleteRecursively(dir);
            }
        }
    }

    private static void deleteRecursively(File f) {
        if (f == null || !f.exists()) {
            return;
        }
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) {
                    deleteRecursively(c);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    // ------------------------------------------------------------------ USB/file export

    public File getExportsDir() {
        return exportsDir;
    }

    /**
     * Write every pending scan as scan-<id>.json (the exact upload body, with
     * embedded imageBase64) plus scan-<id>.jpg. This is the USB/file fallback:
     * copy the JSON to the PC and import it through the host OCR import path.
     */
    public synchronized ExportResult exportPending() throws IOException {
        List<PendingItem> items = listPending();
        if (!exportsDir.exists() && !exportsDir.mkdirs()) {
            throw new IOException("Could not create export folder " + exportsDir.getAbsolutePath());
        }
        int count = 0;
        // Same naming pattern as the "Save invoice for USB" system picker:
        // invoice-<yyyyMMdd-HHmm>-<shortid>.json. Both fallback paths therefore
        // produce an "invoice-*.json" file that office staff can recognise.
        String stamp = new java.text.SimpleDateFormat("yyyyMMdd-HHmm", java.util.Locale.US).format(new java.util.Date());
        for (PendingItem item : items) {
            File srcDir = scanDir(item.scanId);
            byte[] json = readAll(new File(srcDir, "package.json"));
            byte[] jpg = readAll(new File(srcDir, "image.jpg"));
            String sid = item.scanId.length() > 8 ? item.scanId.substring(0, 8) : item.scanId;
            String baseName = "invoice-" + stamp + "-" + sid;
            writeAtomic(new File(exportsDir, baseName + ".json"), json);
            writeAtomic(new File(exportsDir, baseName + ".jpg"), jpg);
            count++;
        }
        String readme = "Pharmacy Scanner - invoice file for USB / local import\n"
                + "======================================================\n"
                + "What to do:\n"
                + "  1. Copy the invoice-<date>-<shortid>.json file to a USB stick. Files saved with\n"
                + "     'Save invoice for USB' in the app use the same invoice-<date>-<shortid>.json naming.\n"
                + "  2. Hand the file to office staff to import on the store computer. The desktop 'Import file'\n"
                + "     control is a separate host follow-up in this POC build - keep the file until it is available.\n"
                + "  3. Importing the same invoice twice must not add a second invoice or draft.\n"
                + "  4. Office staff still verify the rows before anything is posted to stock.\n\n"
                + "The invoice file is the complete package: schemaVersion 1, scanId, capturedAt,\n"
                + "imageBase64 (JPEG), mime, pages[] with positioned text blocks, textBlocks\n"
                + "(lines/elements), row candidates and quality diagnostics. invoice-<date>-<shortid>.jpg is\n"
                + "the same photo as a standalone file (not needed for import).\n\n"
                + "The pairing token is NOT in these files.\n";
        writeAtomic(new File(exportsDir, "README-EXPORT.txt"), readme.getBytes(StandardCharsets.UTF_8));
        // Keep the folder browsable on-device by dropping a small marker file.
        writeAtomic(new File(exportsDir, ".nomedia"), new byte[0]);
        return new ExportResult(count, exportsDir.getAbsolutePath());
    }

    // ------------------------------------------------------------------ pairing (app-private prefs)

    public synchronized String getHostUrl() {
        return prefs.getString(KEY_HOST, "");
    }

    public synchronized void setHostUrl(String hostUrl) {
        prefs.edit().putString(KEY_HOST, hostUrl).apply();
    }

    public synchronized void savePairing(String hostUrl, String deviceId, String token, String deviceName, String storeName) {
        prefs.edit()
                .putString(KEY_HOST, hostUrl)
                .putString(KEY_DEVICE_ID, deviceId)
                .putString(KEY_TOKEN, token)
                .putString(KEY_DEVICE_NAME, deviceName == null ? "" : deviceName)
                .putString(KEY_STORE_NAME, storeName == null ? "" : storeName)
                .apply();
    }

    /** Set/refresh the shop name shown on screen (from the computer's setup status). */
    public synchronized void setStoreName(String storeName) {
        prefs.edit().putString(KEY_STORE_NAME, storeName == null ? "" : storeName).apply();
    }

    public synchronized String getStoreName() {
        return prefs.getString(KEY_STORE_NAME, "");
    }

    public synchronized void clearPairing() {
        prefs.edit().remove(KEY_DEVICE_ID).remove(KEY_TOKEN).remove(KEY_DEVICE_NAME).remove(KEY_STORE_NAME).apply();
    }

    public synchronized boolean isPaired() {
        String token = prefs.getString(KEY_TOKEN, "");
        String deviceId = prefs.getString(KEY_DEVICE_ID, "");
        return !token.isEmpty() && !deviceId.isEmpty();
    }

    public synchronized String getDeviceId() {
        return prefs.getString(KEY_DEVICE_ID, "");
    }

    public synchronized String getToken() {
        return prefs.getString(KEY_TOKEN, "");
    }

    public synchronized String getDeviceName() {
        return prefs.getString(KEY_DEVICE_NAME, "");
    }
}

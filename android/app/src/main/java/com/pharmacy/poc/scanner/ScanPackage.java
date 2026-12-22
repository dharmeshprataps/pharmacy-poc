package com.pharmacy.poc.scanner;

import android.graphics.Bitmap;
import android.graphics.Rect;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.List;

/**
 * Serialises one scan to the host OCR intake JSON (schemaVersion 1).
 *
 * Contract agreed with the host /api/ocr/scans implementation (task-5):
 *  - bbox is in PIXELS of the stored page image, top-left origin: {x,y,w,h}.
 *  - pages[].blocks is the ONLY array the host parses: a flat list of
 *    line-level positioned text fragments (ML Kit returns table cells as
 *    separate lines, so the host can cluster rows by y-centre and split
 *    columns by header x-position).
 *  - textBlocks (nested ML Kit block -> lines -> elements), rows (rebuilt
 *    row candidates) and quality are additive diagnostics; the host ignores
 *    unknown keys and does NOT treat rows as parsed invoice fields.
 *  - imageSha256 is the SHA-256 of the decoded JPEG bytes (base64 image).
 *  - The pairing token is NEVER placed in the package or exports.
 */
public final class ScanPackage {
    public static final int SCHEMA_VERSION = 1;

    private ScanPackage() {
    }

    public static JSONObject buildPackage(
            String scanId,
            String capturedAt,
            Bitmap bitmap,
            byte[] jpeg,
            String imageSha256,
            int rotation,
            ImageQuality.Result quality,
            OcrEngine.Page page,
            String deviceId,
            String deviceName
    ) throws JSONException {
        JSONObject root = new JSONObject();
        root.put("schemaVersion", SCHEMA_VERSION);
        root.put("scanId", scanId);
        root.put("capturedAt", capturedAt);
        root.put("sourceChannel", "android");
        root.put("mime", "image/jpeg");
        root.put("imageBase64", Base64.encodeToString(jpeg, Base64.NO_WRAP));
        root.put("imageSha256", imageSha256);
        root.put("imageBytes", jpeg.length);
        root.put("width", page.width);
        root.put("height", page.height);
        root.put("rotation", rotation);

        if (deviceId != null && !deviceId.isEmpty()) {
            JSONObject device = new JSONObject();
            device.put("deviceId", deviceId);
            if (deviceName != null) {
                device.put("name", deviceName);
            }
            root.put("device", device);
        }

        JSONObject q = new JSONObject();
        if (quality != null) {
            q.put("blurScore", round2(quality.blurScore));
            q.put("glareFraction", round3(quality.glareFraction));
            q.put("contrast", round2(quality.contrast));
            q.put("darkPercentile", round2(quality.darkPercentile));
            q.put("usable", quality.usable);
            JSONArray warns = new JSONArray();
            for (String w : quality.warnings) {
                warns.put(w);
            }
            q.put("warnings", warns);
        }
        root.put("quality", q);

        JSONArray pages = new JSONArray();
        pages.put(pageToJson(page));
        root.put("pages", pages);
        return root;
    }

    private static JSONObject pageToJson(OcrEngine.Page page) throws JSONException {
        JSONObject p = new JSONObject();
        p.put("pageNumber", 1);
        p.put("width", page.width);
        p.put("height", page.height);

        // Flat, line-level positioned text (the host parser reads this).
        JSONArray blocks = new JSONArray();
        for (OcrEngine.TextItem line : page.blocks) {
            JSONObject b = new JSONObject();
            b.put("text", line.text);
            b.put("bbox", bbox(line.bbox));
            putOptFloat(b, "confidence", line.confidence);
            putOptFloat(b, "angle", line.angle);
            blocks.put(b);
        }
        p.put("blocks", blocks);

        // Nested ML Kit structure with elements, for review / debugging.
        JSONArray textBlocks = new JSONArray();
        for (OcrEngine.TextBlock block : page.textBlocks) {
            JSONObject tb = new JSONObject();
            tb.put("text", block.text);
            tb.put("bbox", bbox(block.bbox));
            JSONArray lines = new JSONArray();
            for (OcrEngine.TextItem line : block.lines) {
                JSONObject l = new JSONObject();
                l.put("text", line.text);
                l.put("bbox", bbox(line.bbox));
                putOptFloat(l, "confidence", line.confidence);
                putOptFloat(l, "angle", line.angle);
                JSONArray els = new JSONArray();
                for (OcrEngine.TextItem el : line.elements) {
                    JSONObject e = new JSONObject();
                    e.put("text", el.text);
                    e.put("bbox", bbox(el.bbox));
                    putOptFloat(e, "confidence", el.confidence);
                    els.put(e);
                }
                l.put("elements", els);
                lines.put(l);
            }
            tb.put("lines", lines);
            textBlocks.put(tb);
        }
        p.put("textBlocks", textBlocks);

        // Row candidates (y-centre clustering, x-ordered cells). Diagnostics only.
        JSONArray rows = new JSONArray();
        for (OcrEngine.Row row : page.rows) {
            JSONObject r = new JSONObject();
            r.put("rowIndex", row.index);
            r.put("yCenter", round2(row.yCenter));
            r.put("top", row.top);
            r.put("bottom", row.bottom);
            r.put("text", row.text);
            JSONArray cells = new JSONArray();
            for (OcrEngine.TextItem cell : row.cells) {
                JSONObject c = new JSONObject();
                c.put("text", cell.text);
                c.put("bbox", bbox(cell.bbox));
                putOptFloat(c, "confidence", cell.confidence);
                cells.put(c);
            }
            r.put("cells", cells);
            rows.put(r);
        }
        p.put("rows", rows);
        return p;
    }

    private static JSONObject bbox(Rect r) throws JSONException {
        JSONObject b = new JSONObject();
        b.put("x", r.left);
        b.put("y", r.top);
        b.put("w", r.width());
        b.put("h", r.height());
        return b;
    }

    private static void putOptFloat(JSONObject o, String key, Float value) throws JSONException {
        if (value != null && !value.isNaN() && !value.isInfinite()) {
            o.put(key, round4(value));
        }
    }

    private static double round2(double v) {
        return Math.round(v * 100.0) / 100.0;
    }

    private static double round3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }

    private static double round4(double v) {
        return Math.round(v * 10000.0) / 10000.0;
    }

    public static String sha256Hex(byte[] bytes) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(bytes);
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >> 4) & 0xf, 16));
                sb.append(Character.forDigit(b & 0xf, 16));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    /** Compact JSON summary used for logs / the result panel; never includes image base64 or tokens. */
    public static String summary(JSONObject pkg) {
        try {
            JSONObject page = pkg.getJSONArray("pages").getJSONObject(0);
            int blocks = page.getJSONArray("blocks").length();
            int rows = page.getJSONArray("rows").length();
            int elements = 0;
            JSONArray tbs = page.getJSONArray("textBlocks");
            for (int i = 0; i < tbs.length(); i++) {
                JSONArray lines = tbs.getJSONObject(i).getJSONArray("lines");
                for (int j = 0; j < lines.length(); j++) {
                    elements += lines.getJSONObject(j).getJSONArray("elements").length();
                }
            }
            int textBlocks = tbs.length();
            return "textBlocks=" + textBlocks + " lines=" + blocks + " elements=" + elements
                    + " rows=" + rows + " width=" + page.getInt("width") + " height=" + page.getInt("height");
        } catch (JSONException e) {
            return "summary unavailable: " + e.getMessage();
        }
    }
}

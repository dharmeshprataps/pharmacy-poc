package com.pharmacy.poc.scanner;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.text.InputFilter;
import android.text.InputType;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.core.content.FileProvider;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Pharmacy POC offline invoice scanner companion (single activity, no UI framework).
 *
 * P0 PUR-10: import/capture a printed supplier invoice, rotate/trim, check basic
 * image quality, run the BUNDLED ML Kit OCR on-device (airplane mode safe), and
 * build a positioned-text JSON package with row candidates. Only synthetic
 * invoices are used in this POC; no patient data.
 *
 * P0 PUR-11: pair with the store PC using a short-lived code, keep scans in a
 * private pending queue when the PC is unreachable, upload them over the local
 * Wi-Fi/LAN with the device Bearer token, and remove a scan from pending only
 * after the host acknowledges it. Exporting scan JSON + JPEG to app files is the
 * USB/file import fallback.
 *
 * The app never invents invoice fields and never posts stock/purchases; parsed
 * values are produced and reviewed on the host.
 */
public class MainActivity extends Activity {
    private static final String TAG = "PharmacyScanner";

    private static final int REQ_PICK_IMAGE = 101;
    private static final int REQ_CAPTURE_IMAGE = 102;
    private static final int REQ_CAMERA_PERMISSION = 103;
    private static final int REQ_EXPORT_PACKAGE = 104;

    private static final int MAX_IMAGE_DIM = 1800;
    private static final int MAX_JPEG_BYTES = 2_000_000;
    private static final int MAX_ROWS_SHOWN = 28;

    private static final int BG = 0xFFF4F7F5;
    private static final int CARD = 0xFFFFFFFF;
    private static final int INK = 0xFF123A3A;
    private static final int MUTED = 0xFF5B6B6B;
    private static final int ACCENT = 0xFF0F5C57;
    private static final int OK = 0xFF1B6E4F;
    private static final int WARN = 0xFFB45309;
    private static final int ERR = 0xFFB3261E;

    private ScanStore store;
    private OcrEngine ocrEngine;
    private ExecutorService io;
    private Handler main;

    private Bitmap originalBitmap;
    private Bitmap workingBitmap;
    private int rotationDegrees = 0;
    private String loadedSource = "";
    private ImageQuality.Result quality;
    private int qualityGen = 0;

    private String lastScanId;
    private String lastCapturedAt;
    private String lastPackageJson;
    private String lastImageSha;
    private byte[] lastJpeg;

    private int ocrGen = 0;
    private boolean ocrBusy = false;
    private boolean pairBusy = false;
    private boolean uploadBusy = false;
    private File cameraFile;

    private final List<ScanStore.PendingItem> pendingItems = new ArrayList<>();
    private final List<String> logLines = new ArrayList<>();

    // Views
    private TextView statusView;
    private ImageView preview;
    private TextView qualityView;
    private TextView resultView;
    private TextView pairStatusView;
    private TextView pendingView;
    private TextView logView;
    private EditText hostInput;
    private EditText codeInput;
    private Button sampleBtn;
    private Button pickBtn;
    private Button cameraBtn;
    private Button rotateLeftBtn;
    private Button rotateRightBtn;
    private Button trimBtn;
    private Button resetBtn;
    private Button ocrBtn;
    private Button cancelBtn;
    private Button saveExportBtn;
    private Button exportPickerBtn;
    private Button pairBtn;
    private Button forgetBtn;
    private Button uploadBtn;
    private Button refreshPendingBtn;
    private Button clearPendingBtn;
    private ProgressBar progressBar;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
                | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        store = new ScanStore(this);
        ocrEngine = new OcrEngine();
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());

        buildUi();
        hostInput.setText(store.getHostUrl());
        refreshPairUi();
        refreshPending();
        updateActionStates();
        log("ACTIVITY_START build=" + BuildConfig.BUILD_LABEL + " app=" + BuildConfig.VERSION_NAME);
        Log.i(TAG, "DATA_DIR files=" + getFilesDir().getAbsolutePath() + " externalFiles=" + (getExternalFilesDir(null) == null ? "null" : getExternalFilesDir(null).getAbsolutePath()));
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (store != null) {
            refreshPending();
        }
    }

    @Override
    protected void onDestroy() {
        if (ocrEngine != null) {
            ocrEngine.cancel();
        }
        if (io != null) {
            io.shutdownNow();
        }
        super.onDestroy();
    }

    // ================================================================== UI construction

    private int dp(int v) {
        return Math.round(getResources().getDisplayMetrics().density * v);
    }

    private TextView title(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 23f);
        tv.setTextColor(INK);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(0, dp(4), 0, dp(2));
        return tv;
    }

    private TextView section(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        tv.setTextColor(INK);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(0, dp(16), 0, dp(4));
        return tv;
    }

    private TextView body(String text, float sp, int color) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        tv.setTextColor(color);
        tv.setLineSpacing(dp(2), 1f);
        tv.setPadding(dp(2), dp(2), dp(2), dp(2));
        return tv;
    }

    private Button action(String text, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        b.setTextColor(ACCENT);
        b.setBackgroundColor(CARD);
        b.setMinHeight(dp(46));
        b.setPadding(dp(6), dp(6), dp(6), dp(6));
        b.setOnClickListener(l);
        return b;
    }

    private Button primary(String text, View.OnClickListener l) {
        Button b = action(text, l);
        b.setTextColor(Color.WHITE);
        b.setBackgroundColor(ACCENT);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        return b;
    }

    private EditText edit(String hint) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        e.setTextColor(INK);
        e.setHintTextColor(0xFF8A9997);
        e.setSingleLine(true);
        e.setBackgroundColor(CARD);
        e.setPadding(dp(10), dp(10), dp(10), dp(10));
        return e;
    }

    private LinearLayout row(View... views) {
        LinearLayout r = new LinearLayout(this);
        r.setOrientation(LinearLayout.HORIZONTAL);
        r.setPadding(0, dp(2), 0, dp(2));
        for (View v : views) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            lp.setMargins(dp(3), dp(3), dp(3), dp(3));
            r.addView(v, lp);
        }
        return r;
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(14), dp(8), dp(14), dp(30));
        root.setBackgroundColor(BG);
        scroll.addView(root);

        // ---- Header / status
        root.addView(title("Pharmacy Invoice Scanner"));
        root.addView(body("Offline OCR companion for the Pharmacy POC - PUR-10 / PUR-11.\nSynthetic invoices only. No real patient data. The bundled ML Kit model runs on this phone; no internet is used for OCR.", 12f, MUTED));
        statusView = body("Ready. Load the synthetic sample invoice or choose a photo.", 13f, ACCENT);
        statusView.setPadding(dp(2), dp(8), dp(2), dp(4));
        root.addView(statusView);

        // ---- Image source
        sampleBtn = action("Load sample", v -> loadSample());
        pickBtn = action("Choose photo", v -> pickPhoto());
        cameraBtn = action("Take photo", v -> takePhoto());
        root.addView(row(sampleBtn, pickBtn, cameraBtn));

        preview = new ImageView(this);
        preview.setScaleType(ImageView.ScaleType.FIT_CENTER);
        preview.setBackgroundColor(0xFFE7ECEA);
        preview.setContentDescription("Invoice image preview");
        FrameLayout frame = new FrameLayout(this);
        frame.setPadding(0, dp(6), 0, dp(6));
        frame.addView(preview, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(330)));
        root.addView(frame);

        qualityView = body("No image loaded.", 12.5f, MUTED);
        qualityView.setBackgroundColor(CARD);
        qualityView.setPadding(dp(10), dp(8), dp(10), dp(8));
        root.addView(qualityView);

        rotateLeftBtn = action("Rotate left", v -> rotate(-90));
        rotateRightBtn = action("Rotate right", v -> rotate(90));
        trimBtn = action("Trim margins", v -> trimMargins());
        resetBtn = action("Reset edits", v -> resetEdits());
        root.addView(row(rotateLeftBtn, rotateRightBtn));
        root.addView(row(trimBtn, resetBtn));

        // ---- OCR
        ocrBtn = primary("Run OCR on-device", v -> runOcr());
        cancelBtn = action("Cancel OCR", v -> cancelOcr());
        cancelBtn.setVisibility(View.GONE);
        root.addView(row(ocrBtn, cancelBtn));
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setIndeterminate(true);
        progressBar.setVisibility(View.GONE);
        root.addView(progressBar);
        root.addView(body("The bundled ML Kit text recognizer runs entirely on-device (airplane-mode safe). Progress is shown above; Cancel discards the in-flight scan. OCR rows are candidates for review - nothing is posted automatically.", 11.5f, MUTED));

        resultView = body("No OCR result yet.\nOCR builds: scanId, capturedAt, JPEG image, positioned blocks (pixels), ML Kit lines/elements, and y-centre row candidates. Rows are candidates for review only; the PC parses and reviews them.", 11.5f, INK);
        resultView.setTypeface(Typeface.MONOSPACE);
        resultView.setTextIsSelectable(true);
        resultView.setBackgroundColor(CARD);
        resultView.setPadding(dp(10), dp(8), dp(10), dp(8));
        root.addView(resultView);

        // ---- Export
        saveExportBtn = action("Save export files (pending)", v -> savePendingExports());
        exportPickerBtn = action("Export last package...", v -> exportLastViaPicker());
        root.addView(row(saveExportBtn, exportPickerBtn));
        root.addView(body("USB / file fallback: 'Save export files' writes scan-<id>.json + scan-<id>.jpg into the app's exports folder. Copy the JSON to the PC and import it there (same scanId dedupe as LAN upload). 'Export last package...' lets you pick a location with the system file picker.", 11.5f, MUTED));

        // ---- Pairing
        root.addView(section("Transfer to the store PC (local Wi-Fi / hotspot)"));
        pairStatusView = body("Not paired.", 13f, MUTED);
        pairStatusView.setBackgroundColor(CARD);
        pairStatusView.setPadding(dp(10), dp(8), dp(10), dp(8));
        root.addView(pairStatusView);

        hostInput = edit("PC address, e.g. http://192.168.1.20:4310");
        hostInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        root.addView(hostInput, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        codeInput = edit("8-character pairing code");
        codeInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        codeInput.setFilters(new InputFilter[]{new InputFilter.AllCaps(), new InputFilter.LengthFilter(12)});
        root.addView(codeInput, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        pairBtn = primary("Pair device", v -> pairDevice());
        forgetBtn = action("Forget pairing", v -> forgetPairing());
        root.addView(row(pairBtn, forgetBtn));
        root.addView(body("Ask the PC operator to open the Devices / pairing screen and read the 8-character code (valid 5 minutes, single use). Only private/LAN addresses are accepted (192.168.x.x, 10.x.x.x, 172.16-31.x.x, localhost; on the emulator use http://10.0.2.2:8170). The device token is stored app-privately and is never exported or logged. A revoked/expired token asks you to pair again; pending scans are kept.", 11.5f, MUTED));

        // ---- Pending queue
        root.addView(section("Pending scans (offline queue)"));
        pendingView = body("No pending scans.", 12.5f, INK);
        pendingView.setBackgroundColor(CARD);
        pendingView.setPadding(dp(10), dp(8), dp(10), dp(8));
        root.addView(pendingView);
        uploadBtn = primary("Upload pending scans", v -> uploadPending());
        refreshPendingBtn = action("Refresh", v -> refreshPending());
        clearPendingBtn = action("Clear pending", v -> confirmClearPending());
        root.addView(row(uploadBtn, refreshPendingBtn));
        root.addView(row(clearPendingBtn));
        root.addView(body("Every successful OCR is saved to the private pending queue immediately. Upload removes a scan only after the PC acknowledges it; network/validation failures keep it for retry. 409 conflict or 400 validation scans stay pending so you can export/inspect them. Retry = upload again (attempts are counted).", 11.5f, MUTED));

        // ---- Log
        root.addView(section("Activity log (last 8 events)"));
        logView = body("", 11f, MUTED);
        logView.setTypeface(Typeface.MONOSPACE);
        logView.setTextIsSelectable(true);
        logView.setBackgroundColor(CARD);
        logView.setPadding(dp(10), dp(8), dp(10), dp(8));
        root.addView(logView);
        root.addView(body("Build: " + BuildConfig.BUILD_LABEL + " - app " + BuildConfig.VERSION_NAME + ". Scan data stays on this phone until you upload or export it. No internet/cloud calls; only private LAN addresses are allowed.", 10.5f, MUTED));

        setContentView(scroll);
    }

    // ================================================================== small helpers

    private static String isoNowUtc() {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f.format(new Date());
    }

    private static String clock() {
        return new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
    }

    private static String shortId(String id) {
        if (id == null) {
            return "";
        }
        return id.length() > 8 ? id.substring(0, 8) : id;
    }

    private static String shortTime(String iso) {
        if (iso == null || iso.length() < 16) {
            return iso == null ? "" : iso;
        }
        return iso.substring(0, 10) + " " + iso.substring(11, 16) + " UTC";
    }

    private boolean isDebuggable() {
        return (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    private void setStatus(String text) {
        statusView.setText(text);
        statusView.setTextColor(ACCENT);
    }

    private void setStatusColored(String text, int color) {
        statusView.setText(text);
        statusView.setTextColor(color);
    }

    private void setPairStatus(String text, int color) {
        pairStatusView.setText(text);
        pairStatusView.setTextColor(color);
    }

    private void log(String msg) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            final String m = msg;
            main.post(() -> log(m));
            return;
        }
        Log.i(TAG, msg);
        logLines.add(0, clock() + "  " + msg);
        while (logLines.size() > 8) {
            logLines.remove(logLines.size() - 1);
        }
        if (logView != null) {
            StringBuilder sb = new StringBuilder();
            for (String line : logLines) {
                if (sb.length() > 0) {
                    sb.append('\n');
                }
                sb.append(line);
            }
            logView.setText(sb.toString());
        }
    }

    private void updateActionStates() {
        if (sampleBtn == null) {
            return;
        }
        boolean hasImage = workingBitmap != null;
        boolean busy = ocrBusy;
        sampleBtn.setEnabled(!busy);
        pickBtn.setEnabled(!busy);
        cameraBtn.setEnabled(!busy);
        rotateLeftBtn.setEnabled(hasImage && !busy);
        rotateRightBtn.setEnabled(hasImage && !busy);
        trimBtn.setEnabled(hasImage && !busy);
        resetBtn.setEnabled(hasImage && !busy);
        ocrBtn.setEnabled(hasImage && !busy && quality != null);
        cancelBtn.setVisibility(busy ? View.VISIBLE : View.GONE);
        progressBar.setVisibility(busy ? View.VISIBLE : View.GONE);
        pairBtn.setEnabled(!pairBusy && !uploadBusy && !busy);
        forgetBtn.setEnabled(!uploadBusy && store.isPaired());
        uploadBtn.setEnabled(!uploadBusy && !busy);
        refreshPendingBtn.setEnabled(!uploadBusy);
        clearPendingBtn.setEnabled(!uploadBusy && !pendingItems.isEmpty());
        saveExportBtn.setEnabled(!busy && !uploadBusy);
        exportPickerBtn.setEnabled(lastPackageJson != null && !busy && !uploadBusy);
    }

    // ================================================================== image import / edits

    private void loadSample() {
        if (ocrBusy) {
            return;
        }
        String asset = "invoice.png";
        if (isDebuggable()) {
            String dbg = getIntent().getStringExtra("debugSample");
            if ("invoice.png".equals(dbg) || "invoice_blur.png".equals(dbg) || "invoice_glare.png".equals(dbg)) {
                asset = dbg;
            }
        }
        final String assetName = asset;
        setStatus("Loading synthetic sample invoice...");
        io.execute(() -> {
            try (InputStream in = getAssets().open(assetName)) {
                Bitmap bmp = BitmapFactory.decodeStream(in);
                if (bmp == null) {
                    throw new IOException("decode returned null");
                }
                final Bitmap limited = limitSize(bmp, MAX_IMAGE_DIM);
                main.post(() -> setImage(limited, "sample:" + assetName));
            } catch (Exception e) {
                main.post(() -> setStatusColored("Could not load sample invoice: " + e.getMessage(), ERR));
            }
        });
    }

    private void pickPhoto() {
        if (ocrBusy) {
            return;
        }
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("image/*");
        try {
            startActivityForResult(i, REQ_PICK_IMAGE);
        } catch (ActivityNotFoundException e) {
            setStatusColored("No photo picker available on this device. Use 'Load sample' or 'Take photo'.", WARN);
        }
    }

    private void takePhoto() {
        if (ocrBusy) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA_PERMISSION);
            return;
        }
        launchCamera();
    }

    private void launchCamera() {
        try {
            File dir = new File(getCacheDir(), "camera");
            if (!dir.exists() && !dir.mkdirs()) {
                throw new IOException("could not create camera cache folder");
            }
            cameraFile = new File(dir, "capture-" + System.currentTimeMillis() + ".jpg");
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", cameraFile);
            Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            i.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            i.setClipData(ClipData.newRawUri("invoice capture", uri));
            startActivityForResult(i, REQ_CAPTURE_IMAGE);
            log("CAMERA_START");
        } catch (Exception e) {
            setStatusColored("Could not start the camera app: " + e.getMessage() + ". Use 'Choose photo' or 'Load sample' instead.", WARN);
            log("CAMERA_FAIL " + e.getMessage());
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA_PERMISSION) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                launchCamera();
            } else {
                setStatusColored("Camera permission not granted. Use 'Choose photo' or 'Load sample' instead.", WARN);
            }
        }
    }

    private void loadUri(final Uri uri, final String label) {
        if (ocrBusy) {
            return;
        }
        setStatus("Reading image...");
        io.execute(() -> {
            try {
                final Bitmap bmp = decodeUri(uri);
                main.post(() -> setImage(bmp, label));
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> setStatusColored("Could not read that image: " + msg, ERR));
            }
        });
    }

    private Bitmap decodeUri(Uri uri) throws IOException {
        ContentResolver cr = getContentResolver();
        int orientation = ExifInterface.ORIENTATION_NORMAL;
        try (InputStream exifIn = cr.openInputStream(uri)) {
            if (exifIn != null) {
                ExifInterface exif = new ExifInterface(exifIn);
                orientation = exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            }
        } catch (IOException ignored) {
            // Some images have no EXIF; treat as upright.
        }

        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        try (InputStream in = cr.openInputStream(uri)) {
            if (in == null) {
                throw new IOException("image stream unavailable");
            }
            BitmapFactory.decodeStream(in, null, bounds);
        }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            throw new IOException("not a readable image file");
        }
        int sample = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / sample > MAX_IMAGE_DIM * 2) {
            sample *= 2;
        }
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap bmp;
        try (InputStream in = cr.openInputStream(uri)) {
            if (in == null) {
                throw new IOException("image stream unavailable");
            }
            bmp = BitmapFactory.decodeStream(in, null, opts);
        }
        if (bmp == null) {
            throw new IOException("image could not be decoded");
        }

        Matrix m = new Matrix();
        switch (orientation) {
            case ExifInterface.ORIENTATION_ROTATE_90:
                m.postRotate(90);
                break;
            case ExifInterface.ORIENTATION_ROTATE_180:
                m.postRotate(180);
                break;
            case ExifInterface.ORIENTATION_ROTATE_270:
                m.postRotate(270);
                break;
            default:
                break;
        }
        if (!m.isIdentity()) {
            Bitmap rotated = Bitmap.createBitmap(bmp, 0, 0, bmp.getWidth(), bmp.getHeight(), m, true);
            if (rotated != bmp) {
                bmp.recycle();
                bmp = rotated;
            }
        }
        return limitSize(bmp, MAX_IMAGE_DIM);
    }

    private static Bitmap limitSize(Bitmap bmp, int maxDim) {
        int w = bmp.getWidth();
        int h = bmp.getHeight();
        int m = Math.max(w, h);
        if (m <= maxDim) {
            return bmp;
        }
        float s = maxDim / (float) m;
        int nw = Math.max(1, Math.round(w * s));
        int nh = Math.max(1, Math.round(h * s));
        Bitmap scaled = Bitmap.createScaledBitmap(bmp, nw, nh, true);
        if (scaled != bmp) {
            bmp.recycle();
        }
        return scaled;
    }

    /** Called on the UI thread with a decoded bitmap and its source label. */
    private void setImage(Bitmap bmp, String source) {
        if (bmp == null) {
            setStatusColored("Could not decode that image.", ERR);
            return;
        }
        originalBitmap = bmp;
        workingBitmap = bmp;
        rotationDegrees = 0;
        loadedSource = source;
        quality = null;
        qualityGen++;
        ocrGen++;
        lastScanId = null;
        lastCapturedAt = null;
        lastPackageJson = null;
        lastImageSha = null;
        lastJpeg = null;
        preview.setImageBitmap(bmp);
        resultView.setText("No OCR result yet.\nOCR builds: scanId, capturedAt, JPEG image, positioned blocks (pixels), ML Kit lines/elements, and y-centre row candidates. Rows are candidates for review only; the PC parses and reviews them.");
        refreshQuality();
        updateActionStates();
        setStatusColored("Loaded " + source + " (" + bmp.getWidth() + " x " + bmp.getHeight() + "). Review the quality hint, then run OCR.", ACCENT);
        log("IMAGE_LOADED source=" + source + " size=" + bmp.getWidth() + "x" + bmp.getHeight());
    }

    private void refreshQuality() {
        final Bitmap bmp = workingBitmap;
        if (bmp == null) {
            return;
        }
        final int gen = ++qualityGen;
        quality = null;
        qualityView.setText("Analysing image quality...");
        qualityView.setTextColor(MUTED);
        updateActionStates();
        io.execute(() -> {
            final ImageQuality.Result r;
            try {
                r = ImageQuality.analyze(bmp);
            } catch (RuntimeException e) {
                final String emsg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> {
                    if (gen == qualityGen) {
                        qualityView.setText("Quality check failed: " + emsg);
                        qualityView.setTextColor(WARN);
                    }
                });
                return;
            }
            main.post(() -> {
                if (gen != qualityGen || workingBitmap != bmp) {
                    return;
                }
                quality = r;
                qualityView.setText(ImageQuality.summary(r));
                qualityView.setTextColor(r.usable ? OK : WARN);
                log("QUALITY blur=" + Math.round(r.blurScore) + " contrast=" + Math.round(r.contrast)
                        + " darkP2=" + Math.round(r.darkPercentile) + " highlight=" + Math.round(r.glareFraction * 100f)
                        + "% usable=" + r.usable + " warnings=" + r.warnings.size());
                updateActionStates();
            });
        });
    }

    private void clearOcrForEdit() {
        ocrGen++;
        lastScanId = null;
        lastCapturedAt = null;
        lastPackageJson = null;
        lastImageSha = null;
        lastJpeg = null;
        resultView.setText("Image edited. Run OCR again to create a new scan package (a new scanId is used; previous pending scans stay queued).");
        exportPickerBtn.setEnabled(false);
    }

    private static Bitmap rotateBitmap(Bitmap src, int degrees) {
        if (src == null || degrees % 360 == 0) {
            return src;
        }
        Matrix m = new Matrix();
        m.postRotate(degrees);
        try {
            return Bitmap.createBitmap(src, 0, 0, src.getWidth(), src.getHeight(), m, true);
        } catch (RuntimeException e) {
            return null;
        }
    }

    private void rotate(int delta) {
        if (workingBitmap == null || ocrBusy) {
            return;
        }
        final Bitmap rotated = rotateBitmap(workingBitmap, delta);
        if (rotated == null) {
            setStatusColored("Rotation failed on this image.", ERR);
            return;
        }
        workingBitmap = rotated;
        rotationDegrees = ((rotationDegrees + delta) % 360 + 360) % 360;
        clearOcrForEdit();
        preview.setImageBitmap(rotated);
        refreshQuality();
        updateActionStates();
        setStatusColored("Rotated " + (delta > 0 ? "right" : "left") + " by 90 deg (total " + rotationDegrees + " deg). Run OCR again to rebuild the package.", ACCENT);
        log("IMAGE_ROTATED total=" + rotationDegrees + " size=" + rotated.getWidth() + "x" + rotated.getHeight());
    }

    private void resetEdits() {
        if (originalBitmap == null || ocrBusy) {
            return;
        }
        workingBitmap = originalBitmap;
        rotationDegrees = 0;
        clearOcrForEdit();
        preview.setImageBitmap(originalBitmap);
        refreshQuality();
        updateActionStates();
        setStatusColored("Edits reset to the imported image (" + originalBitmap.getWidth() + " x " + originalBitmap.getHeight() + ").", ACCENT);
        log("IMAGE_RESET size=" + originalBitmap.getWidth() + "x" + originalBitmap.getHeight());
    }

    private void trimMargins() {
        if (workingBitmap == null || ocrBusy) {
            return;
        }
        final Bitmap bmp = workingBitmap;
        setStatus("Looking for the invoice content area...");
        io.execute(() -> {
            try {
                final Bitmap trimmed = trimToInk(bmp);
                if (trimmed == null) {
                    main.post(() -> {
                        setStatusColored("No dark ink found to trim - the image may be blank or washed out. Retake the photo.", WARN);
                        log("TRIM_NONE");
                    });
                    return;
                }
                if (trimmed == bmp) {
                    main.post(() -> {
                        setStatusColored("Nothing to trim - the invoice content already fills the image.", ACCENT);
                        log("TRIM_NOOP size=" + bmp.getWidth() + "x" + bmp.getHeight());
                    });
                    return;
                }
                main.post(() -> {
                    if (workingBitmap != bmp || ocrBusy) {
                        return;
                    }
                    workingBitmap = trimmed;
                    clearOcrForEdit();
                    preview.setImageBitmap(trimmed);
                    refreshQuality();
                    updateActionStates();
                    setStatusColored("Trimmed blank margins to " + trimmed.getWidth() + " x " + trimmed.getHeight() + ". Run OCR again to rebuild the package at the new size.", ACCENT);
                    log("IMAGE_TRIMMED size=" + trimmed.getWidth() + "x" + trimmed.getHeight());
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> setStatusColored("Trim failed: " + msg, ERR));
            }
        });
    }

    /**
     * Auto-trim to the bounding box of dark ink pixels with a small margin.
     * This is a simple automatic crop (not a touch-drag crop); rotation and
     * auto-trim are the implemented corrections. Returns null when no ink is
     * found and the original bitmap when the content already fills the page.
     */
    private static Bitmap trimToInk(Bitmap bmp) {
        int w = bmp.getWidth();
        int h = bmp.getHeight();
        int[] pixels = new int[w * h];
        bmp.getPixels(pixels, 0, w, 0, 0, w, h);
        int minX = w;
        int minY = h;
        int maxX = -1;
        int maxY = -1;
        for (int y = 0; y < h; y++) {
            int row = y * w;
            for (int x = 0; x < w; x++) {
                int c = pixels[row + x];
                int r = (c >> 16) & 0xff;
                int g = (c >> 8) & 0xff;
                int b = c & 0xff;
                int luma = (77 * r + 150 * g + 29 * b) >> 8;
                if (luma < 205) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }
        if (maxX < 0) {
            return null;
        }
        int pad = 24;
        int x0 = Math.max(0, minX - pad);
        int y0 = Math.max(0, minY - pad);
        int x1 = Math.min(w - 1, maxX + pad);
        int y1 = Math.min(h - 1, maxY + pad);
        if (x0 <= 2 && y0 <= 2 && x1 >= w - 3 && y1 >= h - 3) {
            return bmp;
        }
        int cw = x1 - x0 + 1;
        int ch = y1 - y0 + 1;
        if (cw < 64 || ch < 64) {
            return bmp;
        }
        return Bitmap.createBitmap(bmp, x0, y0, cw, ch);
    }

    // ================================================================== OCR

    private void runOcr() {
        if (ocrBusy) {
            return;
        }
        if (workingBitmap == null) {
            setStatusColored("Load or take an invoice photo first.", WARN);
            return;
        }
        if (quality == null) {
            setStatusColored("Still analysing image quality - tap Run OCR again in a moment.", WARN);
            return;
        }
        final Bitmap bmp = workingBitmap;
        final int rot = rotationDegrees;
        final String scanId = UUID.randomUUID().toString();
        final String capturedAt = isoNowUtc();
        final int gen = ++ocrGen;
        final long started = SystemClock.elapsedRealtime();
        final int qualityWarnings = quality.warnings.size();
        ocrBusy = true;
        updateActionStates();
        setStatusColored("Running bundled ML Kit OCR on-device... (no network is used)", ACCENT);
        resultView.setText("OCR in progress...");
        Log.i(TAG, "OCR_START scanId=" + scanId + " size=" + bmp.getWidth() + "x" + bmp.getHeight()
                + " rotation=" + rot + " qualityWarnings=" + qualityWarnings);
        ocrEngine.recognize(bmp, new OcrEngine.Listener() {
            @Override
            public void onResult(final OcrEngine.Page page) {
                main.post(() -> {
                    if (gen != ocrGen) {
                        return;
                    }
                    onOcrSuccess(gen, scanId, capturedAt, bmp, rot, page, started);
                });
            }

            @Override
            public void onFailure(final String message) {
                main.post(() -> {
                    if (gen != ocrGen) {
                        return;
                    }
                    ocrBusy = false;
                    updateActionStates();
                    resultView.setText("OCR failed. No package was created and nothing was saved.");
                    setStatusColored(message + " Nothing was saved - try again.", ERR);
                    log("OCR_FAIL " + message);
                });
            }
        });
    }

    private void cancelOcr() {
        if (!ocrBusy) {
            return;
        }
        ocrGen++;
        ocrBusy = false;
        ocrEngine.cancel();
        updateActionStates();
        resultView.setText("OCR cancelled. No package was created and nothing was saved.");
        setStatusColored("OCR cancelled. No package was created; pending scans are unchanged.", WARN);
        log("OCR_CANCELLED");
    }

    private void onOcrSuccess(final int gen, final String scanId, final String capturedAt, final Bitmap bmp,
                              final int rot, final OcrEngine.Page page, final long started) {
        final ImageQuality.Result q = quality;
        final int rowCount = page.rows.size();
        final int lineCount = page.blocks.size();
        final int elemCount = page.elementCount();
        final int blockCount = page.textBlocks.size();
        final String deviceId = store.getDeviceId();
        final String deviceName = store.getDeviceName();
        Log.i(TAG, "OCR_SUCCESS scanId=" + scanId + " durationMs=" + (SystemClock.elapsedRealtime() - started)
                + " textBlocks=" + blockCount + " lines=" + lineCount + " elements=" + elemCount + " rows=" + rowCount);
        for (OcrEngine.Row r : page.rows) {
            Log.i(TAG, "OCR_ROW " + r.index + ": " + r.text);
        }
        io.execute(() -> {
            try {
                final byte[] jpeg = encodeJpeg(bmp);
                if (jpeg == null) {
                    throw new IOException("JPEG encoding failed or image is too large");
                }
                final String sha = ScanPackage.sha256Hex(jpeg);
                final JSONObject pkg = ScanPackage.buildPackage(scanId, capturedAt, bmp, jpeg, sha, rot, q, page, deviceId, deviceName);
                final String json = pkg.toString();
                store.savePending(scanId, json, jpeg, capturedAt);
                final long jsonBytes = json.getBytes(StandardCharsets.UTF_8).length;
                final String resultText = buildResultText(page, scanId, capturedAt, rot, jpeg.length, jsonBytes, sha);
                final int durationMs = (int) (SystemClock.elapsedRealtime() - started);
                main.post(() -> {
                    if (gen != ocrGen) {
                        return;
                    }
                    ocrBusy = false;
                    lastScanId = scanId;
                    lastCapturedAt = capturedAt;
                    lastPackageJson = json;
                    lastJpeg = jpeg;
                    lastImageSha = sha;
                    resultView.setText(resultText);
                    updateActionStates();
                    refreshPending();
                    if (rowCount <= 2 || lineCount < 4) {
                        setStatusColored("OCR finished but very little text was found (" + lineCount
                                + " lines). Possible glare/blur or the wrong image - retake and compare before uploading. Saved to the pending queue.", WARN);
                    } else {
                        setStatusColored("OCR complete: " + rowCount + " row candidates saved to the pending queue for review ("
                                + durationMs + " ms). Export or upload when ready.", OK);
                    }
                    log("OCR_OK scanId=" + scanId + " rows=" + rowCount + " lines=" + lineCount + " jpeg=" + jpeg.length + "B json=" + jsonBytes + "B pending=true");
                    log("PACKAGE_SAVED scanId=" + scanId + " imageSha256=" + sha);
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> {
                    if (gen != ocrGen) {
                        return;
                    }
                    ocrBusy = false;
                    updateActionStates();
                    resultView.setText("OCR finished, but the package could not be saved. Nothing was queued.");
                    setStatusColored("Saving OCR package failed: " + msg + " Nothing was saved - try again.", ERR);
                    log("OCR_SAVE_FAIL " + msg);
                });
            }
        });
    }

    private String buildResultText(OcrEngine.Page page, String scanId, String capturedAt, int rot, int jpegBytes, long jsonBytes, String sha) {
        StringBuilder sb = new StringBuilder();
        sb.append("Scan ID: ").append(scanId).append('\n');
        sb.append("Captured (UTC): ").append(capturedAt).append('\n');
        sb.append("Image: ").append(page.width).append(" x ").append(page.height).append(" JPEG, ")
                .append(Math.round(jpegBytes / 1024.0)).append(" KB, rotation ").append(rot).append(" deg, sha256 ")
                .append(shortId(sha)).append("...\n");
        sb.append("Package: ").append(Math.round(jsonBytes / 1024.0)).append(" KB (imageBase64 embedded)\n");
        sb.append("OCR: ").append(page.textBlocks.size()).append(" ML Kit blocks / ").append(page.blocks.size())
                .append(" lines / ").append(page.elementCount()).append(" elements / ").append(page.rows.size()).append(" row candidates\n\n");
        sb.append("Row candidates (y-centre clustering, cells left-to-right). Review before posting:\n");
        int shown = Math.min(page.rows.size(), MAX_ROWS_SHOWN);
        for (int i = 0; i < shown; i++) {
            OcrEngine.Row r = page.rows.get(i);
            sb.append(String.format(Locale.US, "%2d. %s", r.index + 1, r.text)).append('\n');
        }
        if (page.rows.size() > shown) {
            sb.append("... ").append(page.rows.size() - shown).append(" more rows are in the package JSON.\n");
        }
        sb.append("\nNo fields are auto-posted. The PC parses the positioned blocks and reviews rows before creating a purchase draft.");
        return sb.toString();
    }

    private static byte[] encodeJpeg(Bitmap bmp) {
        Bitmap current = bmp;
        try {
            for (int q : new int[]{84, 76, 68, 60}) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                if (!current.compress(Bitmap.CompressFormat.JPEG, q, out)) {
                    continue;
                }
                byte[] data = out.toByteArray();
                if (data.length <= MAX_JPEG_BYTES) {
                    return data;
                }
            }
            // Last resort: downscale once and retry.
            int w = Math.max(1, Math.round(current.getWidth() * 0.75f));
            int h = Math.max(1, Math.round(current.getHeight() * 0.75f));
            Bitmap smaller = Bitmap.createScaledBitmap(current, w, h, true);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (smaller.compress(Bitmap.CompressFormat.JPEG, 70, out)) {
                byte[] data = out.toByteArray();
                if (data.length <= MAX_JPEG_BYTES) {
                    return data;
                }
            }
            return null;
        } finally {
            // current is owned by the activity; nothing to recycle here.
        }
    }

    // ================================================================== export

    private void savePendingExports() {
        if (ocrBusy || uploadBusy) {
            return;
        }
        setStatus("Writing export files to app storage...");
        log("EXPORT_BEGIN");
        io.execute(() -> {
            try {
                final ScanStore.ExportResult r = store.exportPending();
                main.post(() -> {
                    updateActionStates();
                    if (r.count == 0) {
                        setStatusColored("No pending scans to export. Run OCR first - every OCR result is saved to the pending queue.", WARN);
                        log("EXPORT_EMPTY dir=" + r.directory);
                    } else {
                        setStatusColored("Saved " + r.count + " package(s) + JPEG(s) to:\n" + r.directory
                                + "\nCopy the scan-*.json files to the PC and import them there (USB/file fallback).", OK);
                        log("EXPORT_OK count=" + r.count + " dir=" + r.directory);
                    }
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> {
                    setStatusColored("Export failed: " + msg, ERR);
                    log("EXPORT_FAIL " + msg);
                });
            }
        });
    }

    private void exportLastViaPicker() {
        if (lastPackageJson == null || lastScanId == null) {
            setStatusColored("Run OCR first, then export the package.", WARN);
            return;
        }
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("application/json");
        i.putExtra(Intent.EXTRA_TITLE, "scan-" + lastScanId + ".json");
        try {
            startActivityForResult(i, REQ_EXPORT_PACKAGE);
        } catch (ActivityNotFoundException e) {
            setStatusColored("No system file picker available. Use 'Save export files (pending)' instead.", WARN);
        }
    }

    private void writeExportToUri(final Uri uri) {
        final String json = lastPackageJson;
        final String scanId = lastScanId;
        if (json == null || scanId == null) {
            return;
        }
        final String name = "scan-" + scanId + ".json";
        log("EXPORT_SAVE_BEGIN " + name);
        io.execute(() -> {
            try (OutputStream out = getContentResolver().openOutputStream(uri, "wt")) {
                if (out == null) {
                    throw new IOException("could not open the chosen location");
                }
                out.write(json.getBytes(StandardCharsets.UTF_8));
                out.flush();
                main.post(() -> {
                    setStatusColored("Exported " + name + " to the chosen location. Import that JSON on the PC (USB/file fallback).", OK);
                    log("EXPORT_SAVED " + name + " bytes=" + json.length());
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> {
                    setStatusColored("Export failed: " + msg, ERR);
                    log("EXPORT_FAIL " + msg);
                });
            }
        });
    }

    // ================================================================== pairing

    private void refreshPairUi() {
        if (store.isPaired()) {
            pairStatusView.setText("Paired with " + store.getHostUrl() + "\nDevice: " + store.getDeviceName()
                    + " (id " + shortId(store.getDeviceId()) + "...). Pending scans can be uploaded.");
            pairStatusView.setTextColor(OK);
        } else {
            pairStatusView.setText("Not paired. Enter the PC address and an 8-character pairing code, then tap Pair device.");
            pairStatusView.setTextColor(MUTED);
        }
    }

    private void pairDevice() {
        if (pairBusy || uploadBusy || ocrBusy) {
            return;
        }
        final String rawHost = hostInput.getText().toString();
        final String code = codeInput.getText().toString().trim().toUpperCase(Locale.ROOT);
        if (code.isEmpty()) {
            setPairStatus("Enter the 8-character pairing code shown on the PC.", WARN);
            return;
        }
        final String base;
        try {
            base = HostClient.normalizeBaseUrl(rawHost);
        } catch (HostClient.HostException e) {
            setPairStatus(e.getMessage(), ERR);
            log("PAIR_INPUT_INVALID code=" + e.code);
            return;
        }
        hostInput.setText(base);
        store.setHostUrl(base);
        final String deviceName = "Pharmacy Scanner (" + Build.MODEL + ")";
        pairBusy = true;
        pairBtn.setText("Pairing...");
        updateActionStates();
        setPairStatus("Pairing with " + base + " ...", ACCENT);
        log("PAIR_BEGIN host=" + base + " device=" + deviceName);
        io.execute(() -> {
            try {
                final HostClient.Pairing p = HostClient.pair(base, code, deviceName);
                final String dname = p.deviceName == null || p.deviceName.isEmpty() ? deviceName : p.deviceName;
                store.savePairing(base, p.deviceId, p.token, dname);
                main.post(() -> {
                    pairBusy = false;
                    pairBtn.setText("Pair device");
                    codeInput.setText("");
                    refreshPairUi();
                    updateActionStates();
                    setPairStatus("Paired with " + base + " as \"" + dname + "\". The pairing code was single-use; the device token is stored app-privately.", OK);
                    log("PAIR_OK deviceId=" + shortId(p.deviceId) + " host=" + base);
                });
            } catch (HostClient.HostException e) {
                final String emsg = e.getMessage();
                final String ecode = e.code;
                final int status = e.httpStatus;
                main.post(() -> {
                    pairBusy = false;
                    pairBtn.setText("Pair device");
                    refreshPairUi();
                    updateActionStates();
                    setPairStatus(emsg, ERR);
                    log("PAIR_FAIL code=" + ecode + " http=" + status);
                });
            } catch (IOException e) {
                final String emsg = HostClient.friendlyNetworkError(e);
                main.post(() -> {
                    pairBusy = false;
                    pairBtn.setText("Pair device");
                    refreshPairUi();
                    updateActionStates();
                    setPairStatus(emsg, ERR);
                    log("PAIR_FAIL network");
                });
            }
        });
    }

    private void forgetPairing() {
        if (uploadBusy) {
            return;
        }
        store.clearPairing();
        refreshPairUi();
        updateActionStates();
        setPairStatus("Pairing forgotten. Pending scans are kept and can be uploaded after pairing again.", ACCENT);
        log("PAIR_FORGOTTEN");
    }

    // ================================================================== pending queue / upload

    private void refreshPending() {
        if (io == null || io.isShutdown()) {
            return;
        }
        io.execute(() -> {
            final List<ScanStore.PendingItem> items = store.listPending();
            main.post(() -> renderPending(items));
        });
    }

    private void renderPending(List<ScanStore.PendingItem> items) {
        pendingItems.clear();
        pendingItems.addAll(items);
        if (items.isEmpty()) {
            pendingView.setText("No pending scans. Every successful OCR is saved here automatically.");
            pendingView.setTextColor(MUTED);
        } else {
            StringBuilder sb = new StringBuilder();
            sb.append("Pending scans (").append(items.size()).append("):");
            for (ScanStore.PendingItem it : items) {
                sb.append("\n- ").append(shortId(it.scanId)).append("  ").append(shortTime(it.capturedAt))
                        .append("  -  ").append(it.status).append(", attempts ").append(it.attempts)
                        .append(", ").append(Math.max(1, it.sizeBytes / 1024)).append(" KB");
                if (it.lastError != null && !it.lastError.isEmpty()) {
                    sb.append("\n    last error: ").append(it.lastError);
                }
            }
            pendingView.setText(sb.toString());
            pendingView.setTextColor(INK);
        }
        updateActionStates();
    }

    private void confirmClearPending() {
        if (pendingItems.isEmpty()) {
            setStatusColored("No pending scans to clear.", ACCENT);
            return;
        }
        new AlertDialog.Builder(this)
                .setTitle("Clear pending scans?")
                .setMessage("Delete all " + pendingItems.size() + " pending scan packages from this phone? Scans already acknowledged on the PC are not affected. Export first if you need a copy. This cannot be undone.")
                .setPositiveButton("Delete pending", (dialog, which) -> {
                    io.execute(() -> {
                        store.clearPending();
                        main.post(() -> {
                            refreshPending();
                            setStatusColored("Pending queue cleared. Acknowledged scans on the PC were not affected.", ACCENT);
                            log("PENDING_CLEARED");
                        });
                    });
                })
                .setNegativeButton("Keep", null)
                .show();
    }

    private void uploadPending() {
        if (uploadBusy || ocrBusy) {
            return;
        }
        if (!store.isPaired()) {
            setStatusColored("Not paired. Enter the PC address + pairing code and tap Pair device first. Scans stay pending offline.", WARN);
            return;
        }
        final String base = store.getHostUrl();
        final String token = store.getToken();
        final String deviceId = store.getDeviceId();
        final String deviceName = store.getDeviceName();
        if (base.isEmpty() || token.isEmpty()) {
            setStatusColored("Pairing is incomplete. Tap Forget pairing and pair again with a new code.", WARN);
            return;
        }
        uploadBusy = true;
        updateActionStates();
        setStatusColored("Uploading pending scans to " + base + " ...", ACCENT);
        log("UPLOAD_BEGIN host=" + base);
        io.execute(() -> {
            final List<ScanStore.PendingItem> items = store.listPending();
            if (items.isEmpty()) {
                main.post(() -> {
                    uploadBusy = false;
                    updateActionStates();
                    setStatusColored("No pending scans to upload.", ACCENT);
                });
                return;
            }
            int ok = 0;
            int failed = 0;
            boolean stopped = false;
            String stopReason = null;
            for (final ScanStore.PendingItem item : items) {
                final String sid = item.scanId;
                main.post(() -> log("UPLOAD_START " + sid));
                try {
                    String json = store.readPendingPackage(sid);
                    // Attach device info if the scan was captured before pairing. The token is NEVER included.
                    try {
                        JSONObject o = new JSONObject(json);
                        if (!o.has("device") && deviceId != null && !deviceId.isEmpty()) {
                            JSONObject dev = new JSONObject();
                            dev.put("deviceId", deviceId);
                            if (deviceName != null && !deviceName.isEmpty()) {
                                dev.put("name", deviceName);
                            }
                            o.put("device", dev);
                            json = o.toString();
                            store.writePendingPackage(sid, json);
                        }
                    } catch (JSONException ignored) {
                        // Send as-is; the host will return a validation error which keeps it pending.
                    }
                    final HostClient.UploadResult r = HostClient.uploadScan(base, token, json);
                    store.acknowledge(sid, r.status, base);
                    ok++;
                    final String status = r.status;
                    final boolean dup = r.duplicate;
                    main.post(() -> {
                        log("UPLOAD_OK " + sid + " status=" + status + (dup ? " duplicate=true" : ""));
                        refreshPending();
                    });
                } catch (HostClient.HostException e) {
                    failed++;
                    final String emsg = e.getMessage();
                    final boolean unauth = e.unauthorized;
                    store.updatePendingState(sid, item.attempts + 1, emsg, unauth ? "auth" : "failed");
                    main.post(() -> {
                        log("UPLOAD_FAIL " + sid + " code=" + e.code + " http=" + e.httpStatus + " " + emsg);
                        if (unauth) {
                            log("PAIRING_CLEARED token_rejected pending_kept=true");
                        }
                    });
                    if (unauth) {
                        // Token rejected/revoked: clear pairing once, keep every scan pending.
                        store.clearPairing();
                        main.post(() -> {
                            refreshPairUi();
                            updateActionStates();
                        });
                        stopped = true;
                        stopReason = emsg;
                        break;
                    }
                } catch (IOException e) {
                    failed++;
                    final String emsg = HostClient.friendlyNetworkError(e);
                    store.updatePendingState(sid, item.attempts + 1, emsg, "failed");
                    main.post(() -> log("UPLOAD_FAIL " + sid + " " + emsg));
                    stopped = true;
                    stopReason = emsg;
                    break;
                } catch (Exception e) {
                    failed++;
                    final String emsg = "Could not read pending scan: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                    store.updatePendingState(sid, item.attempts + 1, emsg, "failed");
                    main.post(() -> log("UPLOAD_FAIL " + sid + " " + emsg));
                }
            }
            final int okFinal = ok;
            final int failedFinal = failed;
            final boolean stoppedFinal = stopped;
            final String reasonFinal = stopReason;
            main.post(() -> {
                uploadBusy = false;
                refreshPending();
                refreshPairUi();
                updateActionStates();
                String msg = "Upload finished: " + okFinal + " acknowledged, " + failedFinal + " failed and kept pending.";
                if (stoppedFinal && reasonFinal != null) {
                    msg += " Stopped early: " + reasonFinal;
                } else if (failedFinal > 0) {
                    msg += " Retry when the PC/package issue is fixed.";
                } else {
                    msg += " Acknowledged scans were removed from the pending queue.";
                }
                setStatusColored(msg, failedFinal == 0 ? OK : WARN);
                log("UPLOAD_DONE ok=" + okFinal + " failed=" + failedFinal + (stoppedFinal ? " stoppedEarly=true" : ""));
            });
        });
    }

    // ================================================================== activity results

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK_IMAGE) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                log("PICK_RESULT ok=true");
                loadUri(data.getData(), "picked photo");
            } else {
                setStatus("Photo selection cancelled.");
            }
        } else if (requestCode == REQ_CAPTURE_IMAGE) {
            if (resultCode == RESULT_OK && cameraFile != null && cameraFile.length() > 0) {
                log("CAMERA_RESULT ok=true bytes=" + cameraFile.length());
                loadUri(Uri.fromFile(cameraFile), "camera photo");
            } else {
                setStatus("Camera capture cancelled - no image loaded.");
            }
        } else if (requestCode == REQ_EXPORT_PACKAGE) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                writeExportToUri(data.getData());
            } else {
                setStatus("Export cancelled - nothing was saved to the chosen location.");
            }
        }
    }
}

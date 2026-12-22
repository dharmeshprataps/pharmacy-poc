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
 * Owner-directed UX follow-up (task-50, 19:00Z chemist-focused acceptance update for
 * PUR-10 / PUR-11). The screen follows one simple sequence:
 *
 *   1 Photo -> 2 Check -> 3 Read -> 4 Send (or save a copy for USB)
 *
 * - Clear photo preview with plain guidance ("Photo is blurry — retake",
 *   "Glare detected — move away from light"), rotate/trim/retry and progress/cancel.
 * - Rows are described as awaiting verification; office staff verify them on the
 *   store computer before anything is posted to stock.
 * - Sending shows connected / waiting / sending / sent / needs-attention states and
 *   explains that an acknowledged upload is received for desktop review.
 * - If the computer is unavailable the invoice stays on this phone and can be saved
 *   as a file for USB import (concise instructions).
 * - Raw quality heuristics, IDs, OCR counts, payload sizes and event logs are hidden
 *   behind the optional "Diagnostic details (support)" section. Source evidence and
 *   technical metadata are still retained in storage (pending package + photo + meta).
 *
 * Everything runs on-device: the bundled ML Kit model needs no internet and there is
 * no online login. The app never invents fields and never posts stock/purchases.
 */
public class MainActivity extends Activity {
    private static final String TAG = "PharmacyScanner";

    private static final int REQ_PICK_IMAGE = 101;
    private static final int REQ_CAPTURE_IMAGE = 102;
    private static final int REQ_CAMERA_PERMISSION = 103;
    private static final int REQ_SAVE_USB = 104;

    private static final int MAX_IMAGE_DIM = 1800;
    private static final int MAX_JPEG_BYTES = 2_000_000;
    private static final int MAX_ROWS_SHOWN = 28;
    private static final int MAX_ACTIVITY = 5;

    private static final int BG = 0xFFF4F7F5;
    private static final int CARD = 0xFFFFFFFF;
    private static final int INK = 0xFF123A3A;
    private static final int MUTED = 0xFF5B6B6B;
    private static final int ACCENT = 0xFF0F5C57;
    private static final int OK = 0xFF1B6E4F;
    private static final int WARN = 0xFFB45309;
    private static final int ERR = 0xFFB3261E;
    private static final int SOFT = 0xFFF1F5F3;
    private static final int WARN_BG = 0xFFFFF4E0;
    private static final int OK_BG = 0xFFE9F5EF;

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
    private String lastRowsText = "";
    private int lastRowCount = 0;
    private int lastLineCount = 0;
    private int lastElementCount = 0;
    private int lastBlockCount = 0;
    private int lastJsonBytes = 0;

    private boolean rowsExpanded = false;
    private boolean diagnosticsExpanded = false;
    private boolean cameraDenied = false;

    private int ocrGen = 0;
    private boolean ocrBusy = false;
    private boolean pairBusy = false;
    private boolean uploadBusy = false;
    private File cameraFile;

    private final List<ScanStore.PendingItem> pendingItems = new ArrayList<>();
    private final List<ScanStore.RecentAck> recentAcks = new ArrayList<>();
    private final List<String> activityLines = new ArrayList<>();
    private final List<String> logLines = new ArrayList<>();

    // USB export queue (newest pending first; falls back to the last in-memory read)
    private final List<String> usbQueue = new ArrayList<>();
    private int usbIndex = 0;
    private int usbSavedCount = 0;

    // Views
    private TextView noticeView;
    private TextView stepView;
    private final TextView[] stepChips = new TextView[4];

    // Photo section
    private LinearLayout photoCard;
    private TextView photoHintView;
    private FrameLayout previewFrame;
    private ImageView preview;
    private TextView qualityHeadlineView;
    private TextView qualityHintView;
    private TextView permissionNoticeView;
    private Button takePhotoBtn;
    private Button choosePhotoBtn;
    private Button sampleBtn;
    private LinearLayout editRow1;
    private LinearLayout editRow2;
    private Button rotateLeftBtn;
    private Button rotateRightBtn;
    private Button trimBtn;
    private Button resetBtn;
    private LinearLayout readRow;
    private Button readBtn;
    private Button cancelBtn;
    private ProgressBar readProgress;
    private TextView readProgressView;

    // Result section
    private LinearLayout resultCard;
    private TextView awaitingSummaryView;
    private Button rowsToggleBtn;
    private TextView rowsView;

    // Send section
    private LinearLayout sendCard;
    private TextView transferStateView;
    private ProgressBar transferProgress;
    private LinearLayout pairBox;
    private EditText codeInput;
    private EditText hostInput;
    private Button pairBtn;
    private TextView pairStatusView;
    private LinearLayout pairedBox;
    private TextView pairedHeadlineView;
    private TextView pairedDetailView;
    private Button forgetBtn;
    private Button sendBtn;
    private LinearLayout pendingBox;
    private TextView pendingEmptyView;
    private TextView recentSentView;
    private TextView usbStatusView;
    private Button usbSaveBtn;
    private Button phoneSaveBtn;

    // Activity + diagnostics
    private LinearLayout activityCard;
    private TextView activityView;
    private Button diagnosticsToggleBtn;
    private LinearLayout diagnosticsBox;
    private TextView diagnosticsView;
    private TextView diagnosticsLogView;
    private Button deletePendingBtn;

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
        updateUiState();
        refreshPending();
        log("ACTIVITY_START build=" + BuildConfig.BUILD_LABEL + " app=" + BuildConfig.VERSION_NAME);
        activity("Ready. Add a photo of the supplier invoice.");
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
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        tv.setTextColor(INK);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(0, 0, 0, dp(6));
        return tv;
    }

    private TextView body(String text, float sp, int color) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        tv.setTextColor(color);
        tv.setLineSpacing(dp(2), 1.05f);
        tv.setPadding(dp(1), dp(2), dp(1), dp(2));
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

    private LinearLayout.LayoutParams weighted() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        lp.setMargins(dp(3), dp(3), dp(3), dp(3));
        return lp;
    }

    private LinearLayout.LayoutParams full() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(3), dp(3), dp(3), dp(3));
        return lp;
    }

    private LinearLayout row(View... views) {
        LinearLayout r = new LinearLayout(this);
        r.setOrientation(LinearLayout.HORIZONTAL);
        r.setPadding(0, dp(1), 0, dp(1));
        for (View v : views) {
            r.addView(v, weighted());
        }
        return r;
    }

    private LinearLayout card() {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setBackgroundColor(CARD);
        c.setPadding(dp(12), dp(12), dp(12), dp(12));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(0, dp(10), 0, 0);
        c.setLayoutParams(lp);
        return c;
    }

    private TextView smallLabel(String text) {
        TextView tv = body(text, 12f, MUTED);
        tv.setPadding(dp(3), dp(8), dp(2), dp(0));
        return tv;
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(14), dp(10), dp(14), dp(36));
        root.setBackgroundColor(BG);
        scroll.addView(root);

        // ---- Header: title, privacy line, four-step indicator, plain step + notice
        root.addView(title(ScannerStates.APP_TITLE));
        root.addView(body(ScannerStates.APP_SUBTITLE, 12.5f, MUTED));
        root.addView(body(ScannerStates.PRIVACY_LINE, 11.5f, MUTED));

        LinearLayout chips = new LinearLayout(this);
        chips.setOrientation(LinearLayout.HORIZONTAL);
        chips.setPadding(0, dp(10), 0, dp(2));
        for (int i = 0; i < 4; i++) {
            TextView chip = new TextView(this);
            chip.setText(ScannerStates.stepChip(i + 1));
            chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            chip.setGravity(Gravity.CENTER);
            chip.setPadding(dp(2), dp(6), dp(2), dp(6));
            stepChips[i] = chip;
            chips.addView(chip, weighted());
        }
        root.addView(chips);

        stepView = body("", 14.5f, ACCENT);
        stepView.setTypeface(Typeface.DEFAULT_BOLD);
        stepView.setPadding(dp(2), dp(8), dp(2), dp(2));
        root.addView(stepView);

        noticeView = body("", 13f, ACCENT);
        noticeView.setPadding(dp(8), dp(7), dp(8), dp(7));
        noticeView.setVisibility(View.GONE);
        root.addView(noticeView);

        // ---- 1/2: Photo
        photoCard = card();
        photoCard.addView(section("Photo"));
        photoHintView = body("Photograph the whole bill on a flat surface, in even light. Check that all rows and the total are inside the frame.", 12.5f, MUTED);
        photoCard.addView(photoHintView);

        preview = new ImageView(this);
        preview.setScaleType(ImageView.ScaleType.FIT_CENTER);
        preview.setBackgroundColor(0xFFE7ECEA);
        preview.setContentDescription("Invoice photo preview");
        previewFrame = new FrameLayout(this);
        previewFrame.setPadding(0, dp(6), 0, dp(6));
        previewFrame.addView(preview, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(300)));
        previewFrame.setVisibility(View.GONE);
        photoCard.addView(previewFrame);

        qualityHeadlineView = body("", 15f, OK);
        qualityHeadlineView.setTypeface(Typeface.DEFAULT_BOLD);
        qualityHeadlineView.setPadding(dp(2), dp(4), dp(2), dp(1));
        qualityHeadlineView.setVisibility(View.GONE);
        photoCard.addView(qualityHeadlineView);
        qualityHintView = body("", 12.5f, MUTED);
        qualityHintView.setVisibility(View.GONE);
        photoCard.addView(qualityHintView);

        permissionNoticeView = body("", 12.5f, WARN);
        permissionNoticeView.setBackgroundColor(WARN_BG);
        permissionNoticeView.setPadding(dp(9), dp(8), dp(9), dp(8));
        permissionNoticeView.setVisibility(View.GONE);
        photoCard.addView(permissionNoticeView);

        takePhotoBtn = action("Take photo", v -> takePhoto());
        choosePhotoBtn = action("Choose photo", v -> pickPhoto());
        sampleBtn = action("Sample invoice", v -> loadSample());
        photoCard.addView(row(takePhotoBtn, choosePhotoBtn, sampleBtn));

        rotateLeftBtn = action("Rotate left", v -> rotate(-90));
        rotateRightBtn = action("Rotate right", v -> rotate(90));
        editRow1 = row(rotateLeftBtn, rotateRightBtn);
        trimBtn = action("Trim edges", v -> trimMargins());
        resetBtn = action("Reset edits", v -> resetEdits());
        editRow2 = row(trimBtn, resetBtn);
        photoCard.addView(editRow1);
        photoCard.addView(editRow2);

        readBtn = primary("Read invoice text", v -> runOcr());
        cancelBtn = action("Cancel", v -> cancelOcr());
        cancelBtn.setVisibility(View.GONE);
        readRow = row(readBtn, cancelBtn);
        photoCard.addView(readRow);

        readProgress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        readProgress.setIndeterminate(true);
        readProgress.setVisibility(View.GONE);
        photoCard.addView(readProgress);
        readProgressView = body("Reading the invoice on this phone…", 12.5f, ACCENT);
        readProgressView.setVisibility(View.GONE);
        photoCard.addView(readProgressView);
        root.addView(photoCard);

        // ---- Read result: awaiting verification
        resultCard = card();
        resultCard.setVisibility(View.GONE);
        resultCard.addView(section("Read result"));
        TextView awaitingTitle = body(ScannerStates.AWAITING_TITLE, 18f, INK);
        awaitingTitle.setTypeface(Typeface.DEFAULT_BOLD);
        awaitingTitle.setPadding(dp(1), dp(2), dp(1), dp(4));
        resultCard.addView(awaitingTitle);
        resultCard.addView(body(ScannerStates.AWAITING_BODY, 12.5f, MUTED));
        awaitingSummaryView = body("", 13f, OK);
        awaitingSummaryView.setTypeface(Typeface.DEFAULT_BOLD);
        awaitingSummaryView.setPadding(dp(1), dp(8), dp(1), dp(2));
        resultCard.addView(awaitingSummaryView);
        rowsToggleBtn = action(ScannerStates.ROWS_TOGGLE_SHOW, v -> toggleRows());
        resultCard.addView(rowsToggleBtn, full());
        rowsView = body("", 11.5f, INK);
        rowsView.setTypeface(Typeface.MONOSPACE);
        rowsView.setBackgroundColor(SOFT);
        rowsView.setPadding(dp(9), dp(8), dp(9), dp(8));
        rowsView.setTextIsSelectable(true);
        rowsView.setVisibility(View.GONE);
        resultCard.addView(rowsView, full());
        root.addView(resultCard);

        // ---- 4: Send or save
        sendCard = card();
        sendCard.addView(section("Send to the store computer"));
        transferStateView = body("", 14.5f, INK);
        transferStateView.setTypeface(Typeface.DEFAULT_BOLD);
        transferStateView.setPadding(dp(1), dp(2), dp(1), dp(6));
        sendCard.addView(transferStateView);
        transferProgress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        transferProgress.setIndeterminate(true);
        transferProgress.setVisibility(View.GONE);
        sendCard.addView(transferProgress);

        // Pairing (not connected yet): readable numbered steps + code + computer address
        pairBox = new LinearLayout(this);
        pairBox.setOrientation(LinearLayout.VERTICAL);
        TextView pairSteps = body(joinLines(ScannerStates.pairSteps()), 13f, INK);
        pairSteps.setBackgroundColor(SOFT);
        pairSteps.setPadding(dp(10), dp(9), dp(10), dp(9));
        pairSteps.setLineSpacing(dp(5), 1.08f);
        pairBox.addView(pairSteps, full());

        codeInput = edit(ScannerStates.CODE_FIELD_HINT);
        codeInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        codeInput.setFilters(new InputFilter[]{new InputFilter.AllCaps(), new InputFilter.LengthFilter(12)});
        codeInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f);
        pairBox.addView(smallLabel("Pairing code from the computer"));
        pairBox.addView(codeInput, full());

        hostInput = edit(ScannerStates.ADDRESS_FIELD_HINT);
        hostInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        pairBox.addView(smallLabel("Store computer address"));
        pairBox.addView(hostInput, full());
        pairBox.addView(body(ScannerStates.PAIR_ADDRESS_HINT, 11.5f, MUTED));

        pairBtn = primary(ScannerStates.PAIR_BUTTON, v -> pairDevice());
        pairBox.addView(pairBtn, full());
        pairStatusView = body("", 12.5f, ACCENT);
        pairStatusView.setVisibility(View.GONE);
        pairBox.addView(pairStatusView);
        sendCard.addView(pairBox);

        // Paired / connected
        pairedBox = new LinearLayout(this);
        pairedBox.setOrientation(LinearLayout.VERTICAL);
        pairedHeadlineView = body("", 15f, OK);
        pairedHeadlineView.setTypeface(Typeface.DEFAULT_BOLD);
        pairedHeadlineView.setPadding(dp(1), dp(2), dp(1), dp(2));
        pairedBox.addView(pairedHeadlineView);
        pairedDetailView = body("", 12.5f, INK);
        pairedBox.addView(pairedDetailView);
        forgetBtn = action(ScannerStates.FORGET_BUTTON, v -> confirmForgetPairing());
        pairedBox.addView(forgetBtn, full());
        pairedBox.setVisibility(View.GONE);
        sendCard.addView(pairedBox);

        sendBtn = primary("Send invoice now", v -> uploadPending());
        sendBtn.setVisibility(View.GONE);
        sendCard.addView(sendBtn, full());

        pendingBox = new LinearLayout(this);
        pendingBox.setOrientation(LinearLayout.VERTICAL);
        pendingEmptyView = body("", 12.5f, MUTED);
        pendingBox.addView(pendingEmptyView);
        sendCard.addView(pendingBox, full());

        recentSentView = body("", 12.5f, OK);
        recentSentView.setPadding(dp(3), dp(6), dp(3), dp(2));
        recentSentView.setVisibility(View.GONE);
        sendCard.addView(recentSentView);

        // Local file / USB fallback (always available, transfer unavailable or not)
        LinearLayout usbBox = new LinearLayout(this);
        usbBox.setOrientation(LinearLayout.VERTICAL);
        usbBox.setBackgroundColor(SOFT);
        usbBox.setPadding(dp(10), dp(10), dp(10), dp(10));
        LinearLayout.LayoutParams usbLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        usbLp.setMargins(dp(3), dp(12), dp(3), dp(3));
        usbBox.setLayoutParams(usbLp);
        TextView usbTitle = body(ScannerStates.USB_TITLE, 14f, INK);
        usbTitle.setTypeface(Typeface.DEFAULT_BOLD);
        usbBox.addView(usbTitle);
        usbBox.addView(body(ScannerStates.USB_BODY, 12.5f, MUTED));
        usbSaveBtn = primary(ScannerStates.USB_BUTTON, v -> startUsbSave());
        phoneSaveBtn = action(ScannerStates.USB_PHONE_BUTTON, v -> saveCopiesOnPhone());
        usbBox.addView(row(usbSaveBtn, phoneSaveBtn));
        usbStatusView = body("", 12.5f, ACCENT);
        usbStatusView.setVisibility(View.GONE);
        usbBox.addView(usbStatusView);
        sendCard.addView(usbBox);
        root.addView(sendCard);

        // ---- Recent activity (plain-language; technical log is under diagnostics)
        activityCard = card();
        activityCard.setVisibility(View.GONE);
        activityCard.addView(section("Recent activity"));
        activityView = body("", 12f, MUTED);
        activityView.setLineSpacing(dp(3), 1.05f);
        activityCard.addView(activityView);
        root.addView(activityCard);

        // ---- Optional diagnostic detail (collapsed by default)
        diagnosticsToggleBtn = action(ScannerStates.DIAGNOSTICS_SHOW, v -> toggleDiagnostics());
        root.addView(diagnosticsToggleBtn, full());
        diagnosticsBox = new LinearLayout(this);
        diagnosticsBox.setOrientation(LinearLayout.VERTICAL);
        diagnosticsBox.setBackgroundColor(CARD);
        diagnosticsBox.setPadding(dp(12), dp(12), dp(12), dp(12));
        diagnosticsBox.setVisibility(View.GONE);
        diagnosticsView = body("", 11f, INK);
        diagnosticsView.setTypeface(Typeface.MONOSPACE);
        diagnosticsView.setTextIsSelectable(true);
        diagnosticsBox.addView(diagnosticsView);
        diagnosticsLogView = body("", 10f, MUTED);
        diagnosticsLogView.setTypeface(Typeface.MONOSPACE);
        diagnosticsLogView.setPadding(0, dp(8), 0, 0);
        diagnosticsBox.addView(diagnosticsLogView);
        deletePendingBtn = action("Delete unsent invoices", v -> confirmClearPending());
        diagnosticsBox.addView(deletePendingBtn, full());
        root.addView(diagnosticsBox);
        LinearLayout.LayoutParams dbgLp = (LinearLayout.LayoutParams) diagnosticsBox.getLayoutParams();
        dbgLp.setMargins(dp(3), dp(6), dp(3), dp(3));
        diagnosticsBox.setLayoutParams(dbgLp);

        root.addView(body("Pharmacy Scanner · offline companion for Pharmacy POC · synthetic data only in this POC", 10.5f, MUTED));

        setContentView(scroll);
    }

    // ================================================================== small helpers

    private static String joinLines(List<String> lines) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < lines.size(); i++) {
            if (i > 0) {
                sb.append('\n');
            }
            sb.append(lines.get(i));
        }
        return sb.toString();
    }

    private static String isoNowUtc() {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f.format(new Date());
    }

    private static String clock() {
        return new SimpleDateFormat("HH:mm", Locale.US).format(new Date());
    }

    private static String clockSeconds() {
        return new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
    }

    private static String shortId(String id) {
        if (id == null) {
            return "";
        }
        return id.length() > 8 ? id.substring(0, 8) : id;
    }

    /** UTC ISO timestamp -> "today 17:24" style short text for activity lines. */
    private static String shortTime(String iso) {
        if (iso == null || iso.length() < 16) {
            return "";
        }
        return iso.substring(11, 16) + " UTC";
    }

    private boolean isDebuggable() {
        return (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    private void notice(String text, int color) {
        if (text == null || text.isEmpty()) {
            noticeView.setText("");
            noticeView.setVisibility(View.GONE);
            return;
        }
        noticeView.setText(text);
        noticeView.setTextColor(color);
        noticeView.setBackgroundColor(color == ERR || color == WARN ? WARN_BG : OK_BG);
        noticeView.setVisibility(View.VISIBLE);
    }

    private void setPairStatus(String text, int color) {
        if (text == null || text.isEmpty()) {
            pairStatusView.setText("");
            pairStatusView.setVisibility(View.GONE);
            return;
        }
        pairStatusView.setText(text);
        pairStatusView.setTextColor(color);
        pairStatusView.setVisibility(View.VISIBLE);
    }

    private void setUsbStatus(String text, int color) {
        if (text == null || text.isEmpty()) {
            usbStatusView.setText("");
            usbStatusView.setVisibility(View.GONE);
            return;
        }
        usbStatusView.setText(text);
        usbStatusView.setTextColor(color);
        usbStatusView.setVisibility(View.VISIBLE);
    }

    /** Technical log (logcat + hidden diagnostics list). Not primary UI copy. */
    private void log(String msg) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            final String m = msg;
            main.post(() -> log(m));
            return;
        }
        Log.i(TAG, msg);
        logLines.add(0, clockSeconds() + "  " + msg);
        while (logLines.size() > 14) {
            logLines.remove(logLines.size() - 1);
        }
        if (diagnosticsLogView != null) {
            diagnosticsLogView.setText(joinLines(logLines));
        }
    }

    /** Plain-language activity line shown in "Recent activity". */
    private void activity(String msg) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            final String m = msg;
            main.post(() -> activity(m));
            return;
        }
        activityLines.add(0, clock() + "  " + msg);
        while (activityLines.size() > MAX_ACTIVITY) {
            activityLines.remove(activityLines.size() - 1);
        }
        if (activityView != null) {
            activityView.setText(joinLines(activityLines));
            activityCard.setVisibility(activityLines.isEmpty() ? View.GONE : View.VISIBLE);
        }
        Log.i(TAG, "UX " + msg);
    }

    // ================================================================== state rendering

    /** Central UI refresh: step sequence, photo/quality, result, transfer and diagnostics. */
    private void updateUiState() {
        if (stepView == null) {
            return;
        }
        boolean hasImage = workingBitmap != null;
        boolean readComplete = lastPackageJson != null;
        ScannerStates.Step step = ScannerStates.stepFor(hasImage, ocrBusy, readComplete);
        stepView.setText(ScannerStates.stepText(step));
        int stepIndex = step == ScannerStates.Step.PHOTO ? 1 : step == ScannerStates.Step.CHECK ? 2 : step == ScannerStates.Step.READ ? 3 : 4;
        for (int i = 0; i < 4; i++) {
            TextView chip = stepChips[i];
            int idx = i + 1;
            if (idx == stepIndex) {
                chip.setBackgroundColor(ACCENT);
                chip.setTextColor(Color.WHITE);
                chip.setTypeface(Typeface.DEFAULT_BOLD);
            } else if (idx < stepIndex) {
                chip.setBackgroundColor(0xFFDCEDE7);
                chip.setTextColor(OK);
                chip.setTypeface(Typeface.DEFAULT);
            } else {
                chip.setBackgroundColor(0xFFE8EEEC);
                chip.setTextColor(MUTED);
                chip.setTypeface(Typeface.DEFAULT);
            }
        }

        // Photo section
        photoHintView.setVisibility(hasImage ? View.GONE : View.VISIBLE);
        previewFrame.setVisibility(hasImage ? View.VISIBLE : View.GONE);
        editRow1.setVisibility(hasImage ? View.VISIBLE : View.GONE);
        editRow2.setVisibility(hasImage ? View.VISIBLE : View.GONE);
        readRow.setVisibility(hasImage ? View.VISIBLE : View.GONE);
        readBtn.setText(ocrBusy ? "Reading…" : "Read invoice text");
        readBtn.setEnabled(hasImage && quality != null && !ocrBusy);
        cancelBtn.setVisibility(ocrBusy ? View.VISIBLE : View.GONE);
        readProgress.setVisibility(ocrBusy ? View.VISIBLE : View.GONE);
        readProgressView.setVisibility(ocrBusy ? View.VISIBLE : View.GONE);
        permissionNoticeView.setVisibility(cameraDenied ? View.VISIBLE : View.GONE);
        if (cameraDenied) {
            permissionNoticeView.setText("Camera permission wasn’t allowed. Choose a photo from the gallery instead, or allow camera access in the phone’s Settings.");
        }

        renderQuality();

        // Result section
        resultCard.setVisibility(readComplete ? View.VISIBLE : View.GONE);
        if (readComplete) {
            awaitingSummaryView.setText(ScannerStates.awaitingSummary(lastRowCount));
            rowsToggleBtn.setText(rowsExpanded ? ScannerStates.ROWS_TOGGLE_HIDE : ScannerStates.ROWS_TOGGLE_SHOW);
            rowsView.setText(lastRowsText);
            rowsView.setVisibility(rowsExpanded ? View.VISIBLE : View.GONE);
        }

        // Photo buttons
        takePhotoBtn.setEnabled(!ocrBusy);
        choosePhotoBtn.setEnabled(!ocrBusy);
        sampleBtn.setEnabled(!ocrBusy);
        rotateLeftBtn.setEnabled(hasImage && !ocrBusy);
        rotateRightBtn.setEnabled(hasImage && !ocrBusy);
        trimBtn.setEnabled(hasImage && !ocrBusy);
        resetBtn.setEnabled(hasImage && !ocrBusy);

        renderTransfer();
        renderDiagnostics();
    }

    private void renderQuality() {
        if (workingBitmap == null) {
            qualityHeadlineView.setVisibility(View.GONE);
            qualityHintView.setVisibility(View.GONE);
            return;
        }
        qualityHeadlineView.setVisibility(View.VISIBLE);
        qualityHintView.setVisibility(View.VISIBLE);
        if (quality == null) {
            qualityHeadlineView.setText("Checking the photo…");
            qualityHeadlineView.setTextColor(MUTED);
            qualityHintView.setText("This takes a moment. The photo stays on this phone.");
            qualityHintView.setVisibility(View.VISIBLE);
            return;
        }
        boolean blurry = quality.blurry;
        boolean glare = quality.glare;
        List<String> advice = ScannerStates.qualityAdvice(blurry, glare);
        if (advice.isEmpty()) {
            qualityHeadlineView.setText(ScannerStates.QUALITY_CLEAR);
            qualityHeadlineView.setTextColor(OK);
            qualityHintView.setText(ScannerStates.qualityHints(false, false));
            qualityHintView.setTextColor(MUTED);
        } else {
            StringBuilder head = new StringBuilder();
            for (int i = 0; i < advice.size(); i++) {
                if (i > 0) {
                    head.append('\n');
                }
                head.append(advice.get(i));
            }
            qualityHeadlineView.setText(head.toString());
            qualityHeadlineView.setTextColor(WARN);
            qualityHintView.setText(ScannerStates.qualityHints(blurry, glare));
            qualityHintView.setTextColor(WARN);
        }
    }

    private void renderTransfer() {
        boolean paired = store.isPaired();
        int waiting = 0;
        int needsAttention = 0;
        for (ScanStore.PendingItem it : pendingItems) {
            if ("failed".equals(it.status) || "auth".equals(it.status) || (it.lastError != null && !it.lastError.isEmpty())) {
                needsAttention++;
            } else {
                waiting++;
            }
        }
        String headline = ScannerStates.transferHeadline(paired, waiting, needsAttention, recentAcks.size(), uploadBusy);
        transferStateView.setText(headline);
        if (uploadBusy) {
            transferStateView.setTextColor(ACCENT);
        } else if (needsAttention > 0) {
            transferStateView.setTextColor(WARN);
        } else if (waiting > 0) {
            transferStateView.setTextColor(paired ? OK : WARN);
        } else if (recentAcks.size() > 0) {
            transferStateView.setTextColor(OK);
        } else {
            transferStateView.setTextColor(MUTED);
        }
        transferProgress.setVisibility(uploadBusy ? View.VISIBLE : View.GONE);

        pairBox.setVisibility(paired ? View.GONE : View.VISIBLE);
        pairedBox.setVisibility(paired ? View.VISIBLE : View.GONE);
        if (paired) {
            pairedHeadlineView.setText(ScannerStates.pairedHeadline(store.getStoreName()));
            pairedDetailView.setText(ScannerStates.pairedDetail(store.getDeviceName(), store.getStoreName()));
        }
        forgetBtn.setEnabled(!uploadBusy && !pairBusy);

        sendBtn.setVisibility(paired && !pendingItems.isEmpty() ? View.VISIBLE : View.GONE);
        sendBtn.setEnabled(paired && !pendingItems.isEmpty() && !uploadBusy && !ocrBusy);
        if (!pendingItems.isEmpty()) {
            sendBtn.setText(pendingItems.size() == 1 ? "Send invoice now" : "Send " + pendingItems.size() + " invoices now");
        }

        // Pending rows: "Waiting to send" / "Sending…" / "Needs attention — …"
        pendingBox.removeAllViews();
        if (pendingItems.isEmpty()) {
            pendingEmptyView.setText(ScannerStates.emptyPendingText(paired));
            pendingEmptyView.setTextColor(MUTED);
            pendingBox.addView(pendingEmptyView);
        } else {
            for (ScanStore.PendingItem it : pendingItems) {
                boolean authError = "auth".equals(it.status);
                boolean failed = "failed".equals(it.status) || (it.lastError != null && !it.lastError.isEmpty());
                String status = ScannerStates.pendingStatus(authError, failed, uploadBusy);
                String when = shortTime(it.capturedAt);
                TextView line = body("Invoice from " + when + "\n" + status, 12.5f, failed ? WARN : INK);
                line.setPadding(dp(3), dp(7), dp(3), dp(3));
                if (failed) {
                    line.setBackgroundColor(WARN_BG);
                    String hint = authError
                            ? "Pair the computer again with a new code. The invoice stays on this phone."
                            : ScannerStates.retryHint();
                    line.setText("Invoice from " + when + "\n" + status + "\n" + hint);
                }
                pendingBox.addView(line, full());
            }
        }

        // Recent sends (the host acknowledged these; they are received for desktop review)
        if (recentAcks.isEmpty()) {
            recentSentView.setVisibility(View.GONE);
        } else {
            StringBuilder sb = new StringBuilder();
            int shown = Math.min(2, recentAcks.size());
            for (int i = 0; i < shown; i++) {
                if (i > 0) {
                    sb.append('\n');
                }
                sb.append("✓ ").append(ScannerStates.sentLine(shortTime(recentAcks.get(i).acknowledgedAt)));
            }
            sb.append("\n").append(ScannerStates.SENT_BODY);
            recentSentView.setText(sb.toString());
            recentSentView.setVisibility(View.VISIBLE);
        }

        // USB / local-file fallback buttons
        boolean hasSomethingToSave = !pendingItems.isEmpty() || lastPackageJson != null;
        usbSaveBtn.setEnabled(hasSomethingToSave && !ocrBusy && !uploadBusy);
        phoneSaveBtn.setEnabled(!pendingItems.isEmpty() && !ocrBusy && !uploadBusy);
        pairBtn.setEnabled(!pairBusy && !uploadBusy && !ocrBusy);
        pairBtn.setText(pairBusy ? ScannerStates.PAIR_BUTTON_BUSY : ScannerStates.PAIR_BUTTON);
        deletePendingBtn.setEnabled(!pendingItems.isEmpty() && !uploadBusy && !ocrBusy);
    }

    private void renderDiagnostics() {
        if (diagnosticsView == null) {
            return;
        }
        StringBuilder sb = new StringBuilder();
        sb.append("Scan ID: ").append(lastScanId == null ? "—" : lastScanId).append('\n');
        sb.append("Captured (UTC): ").append(lastCapturedAt == null ? "—" : lastCapturedAt).append('\n');
        sb.append("Image: ").append(workingBitmap == null ? "—" : workingBitmap.getWidth() + " x " + workingBitmap.getHeight())
                .append(" · rotation ").append(rotationDegrees).append("°\n");
        if (lastJpeg != null) {
            sb.append("JPEG: ").append(lastJpeg.length).append(" B · sha256 ").append(lastImageSha).append('\n');
        }
        if (lastPackageJson != null) {
            sb.append("Package: ").append(lastJsonBytes).append(" B\n");
        }
        if (lastBlockCount > 0) {
            sb.append("Read: ").append(lastBlockCount).append(" blocks / ").append(lastLineCount).append(" lines / ")
                    .append(lastElementCount).append(" elements / ").append(lastRowCount).append(" rows\n");
        }
        if (quality != null) {
            sb.append(String.format(Locale.US, "Photo check: blur %.0f (min %.0f) · contrast %.0f (min %.0f) · dark p2 %.0f · highlight %.0f%% · usable %s · warnings %d\n",
                    quality.blurScore, ImageQuality.BLUR_THRESHOLD, quality.contrast, ImageQuality.CONTRAST_THRESHOLD,
                    quality.darkPercentile, quality.glareFraction * 100f, quality.usable, quality.warnings.size()));
        }
        sb.append("Source: ").append(loadedSource.isEmpty() ? "—" : loadedSource).append('\n');
        sb.append("Pairing: ").append(store.isPaired()
                ? "device " + shortId(store.getDeviceId()) + " @ " + store.getHostUrl() + " · shop=" + (store.getStoreName().isEmpty() ? "—" : store.getStoreName())
                : "not paired").append('\n');
        sb.append("Pending: ").append(pendingItems.size()).append(" · recent acks: ").append(recentAcks.size()).append('\n');
        sb.append("Build: ").append(BuildConfig.BUILD_LABEL).append(" · app ").append(BuildConfig.VERSION_NAME).append('\n');
        sb.append("Files: ").append(getFilesDir().getAbsolutePath()).append('\n');
        sb.append("Exports: ").append(store.getExportsDir().getAbsolutePath());
        diagnosticsView.setText(sb.toString());
        diagnosticsLogView.setText(joinLines(logLines));
        diagnosticsToggleBtn.setText(diagnosticsExpanded ? ScannerStates.DIAGNOSTICS_HIDE : ScannerStates.DIAGNOSTICS_SHOW);
        diagnosticsBox.setVisibility(diagnosticsExpanded ? View.VISIBLE : View.GONE);
    }

    private void toggleRows() {
        rowsExpanded = !rowsExpanded;
        updateUiState();
    }

    private void toggleDiagnostics() {
        diagnosticsExpanded = !diagnosticsExpanded;
        updateUiState();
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
        notice("Loading the sample invoice…", ACCENT);
        io.execute(() -> {
            try (InputStream in = getAssets().open(assetName)) {
                Bitmap bmp = BitmapFactory.decodeStream(in);
                if (bmp == null) {
                    throw new IOException("decode returned null");
                }
                final Bitmap limited = limitSize(bmp, MAX_IMAGE_DIM);
                main.post(() -> {
                    setImage(limited, "sample:" + assetName);
                    activity("Sample invoice added.");
                });
            } catch (Exception e) {
                main.post(() -> notice("Could not load the sample invoice. Try again.", ERR));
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
            notice("No gallery app is available on this phone. Use “Take photo” instead.", WARN);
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
        cameraDenied = false;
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
            notice("Could not open the camera. Choose a photo from the gallery instead.", WARN);
            log("CAMERA_FAIL " + e.getMessage());
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA_PERMISSION) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                cameraDenied = false;
                notice("", ACCENT);
                launchCamera();
            } else {
                cameraDenied = true;
                notice("Camera isn’t allowed. Choose a photo from the gallery instead.", WARN);
                activity("Camera permission not allowed — gallery is still available.");
                log("CAMERA_PERMISSION_DENIED");
                updateUiState();
            }
        }
    }

    private void loadUri(final Uri uri, final String label) {
        if (ocrBusy) {
            return;
        }
        notice("Loading the photo…", ACCENT);
        io.execute(() -> {
            try {
                final Bitmap bmp = decodeUri(uri);
                main.post(() -> {
                    setImage(bmp, label);
                    activity("Photo added.");
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> notice("Could not open that photo. Try another one, or retake it.", ERR));
                log("DECODE_FAIL " + msg);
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

    /** Called on the UI thread with a decoded photo and its source label. */
    private void setImage(Bitmap bmp, String source) {
        if (bmp == null) {
            notice("Could not open that photo. Try again.", ERR);
            return;
        }
        originalBitmap = bmp;
        workingBitmap = bmp;
        rotationDegrees = 0;
        loadedSource = source;
        quality = null;
        qualityGen++;
        ocrGen++;
        resetReadState();
        preview.setImageBitmap(bmp);
        notice("", ACCENT);
        refreshQuality();
        updateUiState();
        log("IMAGE_LOADED source=" + source + " size=" + bmp.getWidth() + "x" + bmp.getHeight());
    }

    private void resetReadState() {
        lastScanId = null;
        lastCapturedAt = null;
        lastPackageJson = null;
        lastImageSha = null;
        lastJpeg = null;
        lastRowsText = "";
        lastRowCount = 0;
        lastLineCount = 0;
        lastElementCount = 0;
        lastBlockCount = 0;
        lastJsonBytes = 0;
        rowsExpanded = false;
    }

    private void refreshQuality() {
        final Bitmap bmp = workingBitmap;
        if (bmp == null) {
            return;
        }
        final int gen = ++qualityGen;
        quality = null;
        updateUiState();
        io.execute(() -> {
            final ImageQuality.Result r;
            try {
                r = ImageQuality.analyze(bmp);
            } catch (RuntimeException e) {
                main.post(() -> {
                    if (gen == qualityGen) {
                        quality = null;
                        updateUiState();
                    }
                });
                return;
            }
            main.post(() -> {
                if (gen != qualityGen || workingBitmap != bmp) {
                    return;
                }
                quality = r;
                log("QUALITY blur=" + Math.round(r.blurScore) + " contrast=" + Math.round(r.contrast)
                        + " darkP2=" + Math.round(r.darkPercentile) + " highlight=" + Math.round(r.glareFraction * 100f)
                        + "% usable=" + r.usable + " warnings=" + r.warnings.size() + " blurry=" + r.blurry + " glare=" + r.glare);
                updateUiState();
            });
        });
    }

    private void clearOcrForEdit() {
        ocrGen++;
        resetReadState();
        updateUiState();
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
            notice("Could not rotate this photo. Try retaking it.", ERR);
            return;
        }
        workingBitmap = rotated;
        rotationDegrees = ((rotationDegrees + delta) % 360 + 360) % 360;
        clearOcrForEdit();
        preview.setImageBitmap(rotated);
        refreshQuality();
        notice("Photo rotated. Check it, then read the invoice again.", ACCENT);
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
        notice("Edits reset to the photo you added.", ACCENT);
        log("IMAGE_RESET size=" + originalBitmap.getWidth() + "x" + originalBitmap.getHeight());
    }

    private void trimMargins() {
        if (workingBitmap == null || ocrBusy) {
            return;
        }
        final Bitmap bmp = workingBitmap;
        notice("Trimming empty edges…", ACCENT);
        io.execute(() -> {
            try {
                final Bitmap trimmed = trimToInk(bmp);
                if (trimmed == null) {
                    main.post(() -> notice("No invoice text was found to trim. Retake the photo in better light.", WARN));
                    log("TRIM_NONE");
                    return;
                }
                if (trimmed == bmp) {
                    main.post(() -> notice("Nothing to trim — the invoice already fills the photo.", ACCENT));
                    log("TRIM_NOOP size=" + bmp.getWidth() + "x" + bmp.getHeight());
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
                    notice("Empty edges trimmed. Check the photo, then read the invoice again.", ACCENT);
                    log("IMAGE_TRIMMED size=" + trimmed.getWidth() + "x" + trimmed.getHeight());
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> notice("Could not trim the photo. Try retaking it.", ERR));
                log("TRIM_FAIL " + msg);
            }
        });
    }

    /**
     * Auto-trim to the bounding box of dark ink pixels with a small margin.
     * This is an automatic crop; there is no manual touch-crop or deskew.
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

    // ================================================================== read (on-device OCR)

    private void runOcr() {
        if (ocrBusy) {
            return;
        }
        if (workingBitmap == null) {
            notice("Add a photo of the invoice first.", WARN);
            return;
        }
        if (quality == null) {
            notice("Still checking the photo — tap “Read invoice text” again in a moment.", WARN);
            return;
        }
        final Bitmap bmp = workingBitmap;
        final int rot = rotationDegrees;
        final String scanId = UUID.randomUUID().toString();
        final String capturedAt = isoNowUtc();
        final int gen = ++ocrGen;
        final long started = SystemClock.elapsedRealtime();
        final int qualityWarnings = quality.warnings.size();
        resetReadState();
        ocrBusy = true;
        updateUiState();
        notice("Reading the invoice on this phone… You can cancel at any time.", ACCENT);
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
                    updateUiState();
                    notice("Couldn’t read the invoice. Try again, or retake the photo.", ERR);
                    activity("Reading failed — nothing was saved.");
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
        updateUiState();
        notice("Reading cancelled. Nothing was saved; invoices already on this phone are unchanged.", WARN);
        activity("Reading cancelled — nothing saved.");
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
        final String rowsText = buildRowsText(page);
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
                    lastRowsText = rowsText;
                    lastRowCount = rowCount;
                    lastLineCount = lineCount;
                    lastElementCount = elemCount;
                    lastBlockCount = blockCount;
                    lastJsonBytes = (int) jsonBytes;
                    updateUiState();
                    refreshPending();
                    if (rowCount <= 2 || lineCount < 4) {
                        notice("Only a little text was found. Check the photo and retake if it looks wrong — the invoice is saved on this phone.", WARN);
                        activity("Invoice read, but only a little text was found — check the photo and retake if needed.");
                    } else {
                        notice("Invoice read. It is awaiting verification — send it, or save a copy for USB.", OK);
                        activity("Invoice read and saved on this phone — awaiting verification.");
                    }
                    log("OCR_OK scanId=" + scanId + " rows=" + rowCount + " lines=" + lineCount + " jpeg=" + jpeg.length + "B json=" + jsonBytes + "B pending=true");
                    log("PACKAGE_SAVED scanId=" + scanId + " imageSha256=" + sha + " ms=" + durationMs);
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> {
                    if (gen != ocrGen) {
                        return;
                    }
                    ocrBusy = false;
                    updateUiState();
                    notice("The invoice was read, but it could not be saved on this phone. Try again.", ERR);
                    activity("Could not save the read invoice — try again.");
                    log("OCR_SAVE_FAIL " + msg);
                });
            }
        });
    }

    /** Plain numbered row list for the optional "See what was read" area. */
    private String buildRowsText(OcrEngine.Page page) {
        StringBuilder sb = new StringBuilder();
        int shown = Math.min(page.rows.size(), MAX_ROWS_SHOWN);
        for (int i = 0; i < shown; i++) {
            OcrEngine.Row r = page.rows.get(i);
            sb.append(String.format(Locale.US, "%2d. %s", r.index + 1, r.text)).append('\n');
        }
        if (page.rows.size() > shown) {
            sb.append("… ").append(page.rows.size() - shown).append(" more rows are in the invoice file.\n");
        }
        sb.append("\nThese are the lines the phone read. Office staff check them on the store computer.");
        return sb.toString();
    }

    private static byte[] encodeJpeg(Bitmap bmp) {
        Bitmap current = bmp;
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
    }

    // ================================================================== USB / local file fallback

    private void startUsbSave() {
        if (ocrBusy || uploadBusy) {
            return;
        }
        usbQueue.clear();
        for (ScanStore.PendingItem it : pendingItems) {
            usbQueue.add(it.scanId);
        }
        if (usbQueue.isEmpty() && lastPackageJson != null && lastScanId != null) {
            usbQueue.add(lastScanId);
        }
        if (usbQueue.isEmpty()) {
            notice("Read an invoice first — then you can save a copy for USB.", WARN);
            setUsbStatus("Read an invoice first — then you can save a copy for USB.", WARN);
            return;
        }
        usbIndex = 0;
        usbSavedCount = 0;
        setUsbStatus("", ACCENT);
        launchUsbPicker();
    }

    private void launchUsbPicker() {
        if (usbIndex >= usbQueue.size()) {
            notice(ScannerStates.savedForUsb(usbSavedCount), OK);
            setUsbStatus(ScannerStates.savedForUsb(usbSavedCount), OK);
            activity("Saved " + usbSavedCount + (usbSavedCount == 1 ? " invoice file" : " invoice files") + " for USB.");
            log("USB_SAVE_DONE count=" + usbSavedCount);
            usbQueue.clear();
            usbSavedCount = 0;
            return;
        }
        final String scanId = usbQueue.get(usbIndex);
        String when = new SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(new Date());
        String title = "invoice-" + when + "-" + shortId(scanId) + ".json";
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("application/json");
        i.putExtra(Intent.EXTRA_TITLE, title);
        try {
            startActivityForResult(i, REQ_SAVE_USB);
        } catch (ActivityNotFoundException e) {
            notice("No file picker is available on this phone. Use “Save copies on this phone” instead.", WARN);
            setUsbStatus("No file picker is available on this phone. Use “Save copies on this phone” instead.", WARN);
            usbQueue.clear();
        }
    }

    private void writeUsbFile(final Uri uri) {
        final String scanId = usbQueue.get(usbIndex);
        final String name = "invoice-" + new SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(new Date()) + "-" + shortId(scanId) + ".json";
        log("USB_SAVE_BEGIN " + name);
        io.execute(() -> {
            try {
                String json;
                if (lastScanId != null && lastScanId.equals(scanId) && lastPackageJson != null && !pendingContains(scanId)) {
                    json = lastPackageJson;
                } else {
                    json = store.readPendingPackage(scanId);
                }
                try (OutputStream out = getContentResolver().openOutputStream(uri, "wt")) {
                    if (out == null) {
                        throw new IOException("could not open the chosen location");
                    }
                    out.write(json.getBytes(StandardCharsets.UTF_8));
                    out.flush();
                }
                main.post(() -> {
                    usbSavedCount++;
                    log("USB_SAVE_OK " + name + " bytes=" + json.length());
                    usbIndex++;
                    launchUsbPicker();
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> {
                    notice("Couldn’t save the invoice file. Try again, or use “Save copies on this phone”.", ERR);
                    setUsbStatus("Couldn’t save the invoice file. Try again, or use “Save copies on this phone”.", ERR);
                    activity("Couldn’t save the invoice file for USB.");
                    log("USB_SAVE_FAIL " + msg);
                    usbQueue.clear();
                    usbSavedCount = 0;
                });
            }
        });
    }

    private boolean pendingContains(String scanId) {
        for (ScanStore.PendingItem it : pendingItems) {
            if (it.scanId.equals(scanId)) {
                return true;
            }
        }
        return false;
    }

    /** Write copies of all unsent invoices into the app's exports folder (no picker needed). */
    private void saveCopiesOnPhone() {
        if (ocrBusy || uploadBusy) {
            return;
        }
        notice("Saving copies on this phone…", ACCENT);
        log("EXPORT_BEGIN");
        io.execute(() -> {
            try {
                final ScanStore.ExportResult r = store.exportPending();
                main.post(() -> {
                    if (r.count == 0) {
                        notice("Read an invoice first — there is nothing to save yet.", WARN);
                        setUsbStatus("Read an invoice first — there is nothing to save yet.", WARN);
                        log("EXPORT_EMPTY dir=" + r.directory);
                    } else {
                        notice(ScannerStates.savedOnPhone(r.count), OK);
                        setUsbStatus(ScannerStates.savedOnPhone(r.count), OK);
                        activity("Saved " + r.count + (r.count == 1 ? " copy" : " copies") + " on this phone.");
                        log("EXPORT_OK count=" + r.count + " dir=" + r.directory);
                    }
                    updateUiState();
                });
            } catch (Exception e) {
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                main.post(() -> {
                    notice("Couldn’t save copies on this phone. Try “Save invoice for USB” instead.", ERR);
                    setUsbStatus("Couldn’t save copies on this phone. Try “Save invoice for USB” instead.", ERR);
                    log("EXPORT_FAIL " + msg);
                });
            }
        });
    }

    // ================================================================== pairing

    private void pairDevice() {
        if (pairBusy || uploadBusy || ocrBusy) {
            return;
        }
        final String rawHost = hostInput.getText().toString();
        final String code = codeInput.getText().toString().trim().toUpperCase(Locale.ROOT);
        if (code.isEmpty()) {
            setPairStatus("Type the 8-character code shown on the store computer.", WARN);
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
        setPairStatus("Pairing with the store computer…", ACCENT);
        updateUiState();
        log("PAIR_BEGIN host=" + base + " device=" + deviceName);
        io.execute(() -> {
            try {
                final HostClient.Pairing p = HostClient.pair(base, code, deviceName);
                final String dname = p.deviceName == null || p.deviceName.isEmpty() ? deviceName : p.deviceName;
                String shop = p.storeName == null ? "" : p.storeName;
                if (shop.isEmpty()) {
                    // The pair response does not guarantee a shop name; the public setup
                    // status on the store computer carries it (best effort, no login).
                    shop = HostClient.fetchStoreName(base);
                }
                store.savePairing(base, p.deviceId, p.token, dname, shop);
                final String shopFinal = shop;
                main.post(() -> {
                    pairBusy = false;
                    codeInput.setText("");
                    setPairStatus("", ACCENT);
                    updateUiState();
                    notice("Connected to the store computer. This phone is paired as “" + dname + "”.", OK);
                    activity("Connected to the store computer.");
                    log("PAIR_OK deviceId=" + shortId(p.deviceId) + " host=" + base + " shop=" + (shopFinal.isEmpty() ? "?" : shopFinal));
                });
            } catch (HostClient.HostException e) {
                final String emsg = e.getMessage();
                final String ecode = e.code;
                final int status = e.httpStatus;
                main.post(() -> {
                    pairBusy = false;
                    updateUiState();
                    setPairStatus(emsg, ERR);
                    activity("Couldn’t connect: " + emsg);
                    log("PAIR_FAIL code=" + ecode + " http=" + status);
                });
            } catch (IOException e) {
                final String emsg = HostClient.friendlyNetworkError(e);
                main.post(() -> {
                    pairBusy = false;
                    updateUiState();
                    setPairStatus(emsg, ERR);
                    activity("Couldn’t connect to the store computer — check the Wi-Fi or hotspot.");
                    log("PAIR_FAIL network");
                });
            }
        });
    }

    private void confirmForgetPairing() {
        if (uploadBusy) {
            return;
        }
        new AlertDialog.Builder(this)
                .setTitle("Forget this computer?")
                .setMessage("This phone will stop sending invoices to the store computer. Invoices already saved on this phone stay here, and you can pair again with a new code.")
                .setPositiveButton("Forget pairing", (dialog, which) -> {
                    store.clearPairing();
                    setPairStatus("", ACCENT);
                    updateUiState();
                    notice("Pairing forgotten. Invoices on this phone are kept.", ACCENT);
                    activity("Pairing forgotten — invoices on this phone are kept.");
                    log("PAIR_FORGOTTEN");
                })
                .setNegativeButton("Keep pairing", null)
                .show();
    }

    // ================================================================== pending queue / send

    private void refreshPending() {
        if (io == null || io.isShutdown()) {
            return;
        }
        io.execute(() -> {
            final List<ScanStore.PendingItem> items = store.listPending();
            final List<ScanStore.RecentAck> acks = store.listRecentAcknowledged(3);
            main.post(() -> {
                pendingItems.clear();
                pendingItems.addAll(items);
                recentAcks.clear();
                recentAcks.addAll(acks);
                updateUiState();
            });
        });
    }

    private void confirmClearPending() {
        if (pendingItems.isEmpty()) {
            notice("There are no unsent invoices to delete.", ACCENT);
            return;
        }
        new AlertDialog.Builder(this)
                .setTitle("Delete unsent invoices?")
                .setMessage("Delete all " + pendingItems.size() + " unsent invoice(s) from this phone? Invoices already received by the store computer are not affected. Save a copy for USB first if you need one. This cannot be undone.")
                .setPositiveButton("Delete unsent", (dialog, which) -> {
                    io.execute(() -> {
                        store.clearPending();
                        main.post(() -> {
                            refreshPending();
                            notice("Unsent invoices deleted from this phone.", ACCENT);
                            activity("Deleted unsent invoices from this phone.");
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
            notice("Pair the store computer before sending. Your invoice stays saved on this phone.", WARN);
            return;
        }
        final String base = store.getHostUrl();
        final String token = store.getToken();
        final String deviceId = store.getDeviceId();
        final String deviceName = store.getDeviceName();
        if (base.isEmpty() || token.isEmpty()) {
            notice("Pairing is incomplete. Tap “Forget this computer” and pair again with a new code.", WARN);
            return;
        }
        uploadBusy = true;
        updateUiState();
        notice("Sending invoice to the store computer…", ACCENT);
        log("UPLOAD_BEGIN host=" + base);
        io.execute(() -> {
            final List<ScanStore.PendingItem> items = store.listPending();
            if (items.isEmpty()) {
                main.post(() -> {
                    uploadBusy = false;
                    updateUiState();
                    notice("Nothing waiting to send.", ACCENT);
                });
                return;
            }
            int ok = 0;
            int failed = 0;
            boolean stopped = false;
            boolean authCleared = false;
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
                    main.post(() -> log("UPLOAD_OK " + sid + " status=" + status + (dup ? " duplicate=true" : "")));
                } catch (HostClient.HostException e) {
                    failed++;
                    final String emsg = e.getMessage();
                    final boolean unauth = e.unauthorized;
                    store.updatePendingState(sid, item.attempts + 1, emsg, unauth ? "auth" : "failed");
                    main.post(() -> log("UPLOAD_FAIL " + sid + " code=" + e.code + " http=" + e.httpStatus + " " + emsg));
                    if (unauth) {
                        // Token rejected/revoked: clear pairing once, keep every scan pending.
                        store.clearPairing();
                        authCleared = true;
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
                    final String emsg = "Could not read the invoice saved on this phone: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                    store.updatePendingState(sid, item.attempts + 1, emsg, "failed");
                    main.post(() -> log("UPLOAD_FAIL " + sid + " " + emsg));
                }
            }
            final int okFinal = ok;
            final int failedFinal = failed;
            final boolean stoppedFinal = stopped;
            final boolean authFinal = authCleared;
            final String reasonFinal = stopReason;
            main.post(() -> {
                uploadBusy = false;
                refreshPending();
                updateUiState();
                String msg;
                if (okFinal > 0 && failedFinal == 0) {
                    notice("Sent — received for desktop review. Office staff will verify the rows before anything is posted.", OK);
                    activity(okFinal == 1 ? "Invoice sent — received for desktop review." : okFinal + " invoices sent — received for desktop review.");
                } else if (okFinal > 0) {
                    notice("Sent " + okFinal + "; " + failedFinal + " still saved on this phone. Try again to send the rest.", WARN);
                    activity("Sent " + okFinal + " invoice(s); " + failedFinal + " kept on this phone.");
                } else if (authFinal) {
                    notice(reasonFinal == null ? "The store computer didn’t accept this phone. Pair again with a new code — the invoice is still saved on this phone." : reasonFinal, WARN);
                    if (authFinal) {
                        activity("Pairing ended — pair again with a new code to send. Invoice kept on this phone.");
                    }
                } else if (stoppedFinal) {
                    notice("Couldn’t send — the invoice is still saved on this phone. Check the Wi-Fi or hotspot and that Pharmacy POC is open, then try again.", WARN);
                    activity("Couldn’t send — invoice kept on this phone.");
                } else {
                    notice("Couldn’t send. The invoice is still saved on this phone — try again or save a copy for USB.", WARN);
                    activity("Couldn’t send — invoice kept on this phone.");
                }
                log("UPLOAD_DONE ok=" + okFinal + " failed=" + failedFinal + (stoppedFinal ? " stoppedEarly=true" : "") + (authFinal ? " authCleared=true" : ""));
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
                notice("Photo selection cancelled.", ACCENT);
            }
        } else if (requestCode == REQ_CAPTURE_IMAGE) {
            if (resultCode == RESULT_OK && cameraFile != null && cameraFile.length() > 0) {
                log("CAMERA_RESULT ok=true bytes=" + cameraFile.length());
                cameraDenied = false;
                loadUri(Uri.fromFile(cameraFile), "camera photo");
            } else {
                notice("Camera cancelled — no photo was added.", ACCENT);
            }
        } else if (requestCode == REQ_SAVE_USB) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                writeUsbFile(data.getData());
            } else {
                usbQueue.clear();
                usbSavedCount = 0;
                notice("Saving for USB cancelled. The invoice is still saved on this phone.", WARN);
                setUsbStatus("Saving for USB cancelled. The invoice is still saved on this phone.", WARN);
                log("USB_SAVE_CANCELLED");
            }
        }
    }
}

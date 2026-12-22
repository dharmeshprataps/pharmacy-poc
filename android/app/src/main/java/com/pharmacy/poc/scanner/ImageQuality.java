package com.pharmacy.poc.scanner;

import android.graphics.Bitmap;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Cheap on-device image quality heuristics shown BEFORE the user runs OCR.
 * These are advisory guidance only: the app never invents or estimates invoice
 * fields. If OCR then returns almost no text, the UI asks the user to retake /
 * review as well.
 *
 * Heuristics (calibrated on the bundled synthetic invoice + degraded variants):
 *  - blur score  : variance of a 4-neighbour Laplacian over a max-600px grayscale copy.
 *                  Sharp synthetic invoice ~2277; heavy blur (radius 3.2) ~24.
 *                  Below BLUR_THRESHOLD => "may be blurry".
 *  - contrast    : p95 - p2 of luminance. Sharp invoice ~194; wet/glare/blurred < 100.
 *  - dark p2     : 2nd percentile luminance. Sharp invoice ~61; washed-out ~160.
 *                  High dark percentile or low contrast => "washed-out highlights /
 *                  possible glare or overexposure".
 *  - glareFraction: share of pixels at luma >= 250. Reported for diagnostics only;
 *                  a mostly-white printed invoice legitimately scores ~0.96, so it is
 *                  NOT used to raise a glare warning on its own.
 */
public final class ImageQuality {
    public static final float BLUR_THRESHOLD = 120f;
    public static final float CONTRAST_THRESHOLD = 120f;
    public static final float DARK_PERCENTILE_LIMIT = 110f;
    private static final int ANALYSIS_MAX_DIM = 600;

    public static final class Result {
        public final float blurScore;
        public final float glareFraction;
        public final float contrast;
        public final float darkPercentile;
        public final float meanLuma;
        public final boolean usable;
        public final List<String> warnings;
        /** Plain-guidance flags used by the scanner UI (blur / glare-or-washout). */
        public final boolean blurry;
        public final boolean glare;

        Result(float blurScore, float glareFraction, float contrast, float darkPercentile, float meanLuma,
               List<String> warnings, boolean blurry, boolean glare) {
            this.blurScore = blurScore;
            this.glareFraction = glareFraction;
            this.contrast = contrast;
            this.darkPercentile = darkPercentile;
            this.meanLuma = meanLuma;
            this.warnings = Collections.unmodifiableList(warnings);
            this.usable = warnings.isEmpty();
            this.blurry = blurry;
            this.glare = glare;
        }
    }

    private ImageQuality() {
    }

    public static Result analyze(Bitmap bitmap) {
        int srcW = bitmap.getWidth();
        int srcH = bitmap.getHeight();
        float scale = Math.min(1f, ANALYSIS_MAX_DIM / (float) Math.max(srcW, srcH));
        int w = Math.max(2, Math.round(srcW * scale));
        int h = Math.max(2, Math.round(srcH * scale));
        Bitmap scaled = (w == srcW && h == srcH) ? bitmap : Bitmap.createScaledBitmap(bitmap, w, h, true);
        int[] pixels = new int[w * h];
        scaled.getPixels(pixels, 0, w, 0, 0, w, h);
        if (scaled != bitmap) {
            scaled.recycle();
        }

        int n = w * h;
        int[] luma = new int[n];
        long[] hist = new long[256];
        long sum = 0;
        int clipped = 0;
        for (int i = 0; i < n; i++) {
            int c = pixels[i];
            int r = (c >> 16) & 0xff;
            int g = (c >> 8) & 0xff;
            int b = c & 0xff;
            int y = (77 * r + 150 * g + 29 * b) >> 8;
            luma[i] = y;
            hist[y]++;
            sum += y;
            if (y >= 250) clipped++;
        }
        float mean = sum / (float) n;
        float glareFraction = clipped / (float) n;

        // Percentiles (2 and 95) from the luminance histogram.
        long p2Target = Math.max(1L, Math.round(n * 0.02));
        long p95Target = Math.max(1L, Math.round(n * 0.95));
        int p2 = 0;
        int p95 = 255;
        long acc = 0;
        boolean p2Found = false;
        for (int y = 0; y < 256; y++) {
            acc += hist[y];
            if (!p2Found && acc >= p2Target) {
                p2 = y;
                p2Found = true;
            }
            if (acc >= p95Target) {
                p95 = y;
                break;
            }
        }
        float contrast = p95 - p2;

        // Variance of the 4-neighbour Laplacian (skip a 1px border).
        double lapSum = 0;
        double lapSqSum = 0;
        long lapCount = 0;
        for (int y = 1; y < h - 1; y++) {
            int row = y * w;
            for (int x = 1; x < w - 1; x++) {
                int idx = row + x;
                int lap = luma[idx - 1] + luma[idx + 1] + luma[idx - w] + luma[idx + w] - 4 * luma[idx];
                lapSum += lap;
                lapSqSum += (double) lap * lap;
                lapCount++;
            }
        }
        double lapMean = lapCount == 0 ? 0 : lapSum / lapCount;
        double lapVar = lapCount == 0 ? 0 : Math.max(0, lapSqSum / lapCount - lapMean * lapMean);
        float blurScore = (float) lapVar;

        List<String> warnings = new ArrayList<>();
        boolean blurry = blurScore < BLUR_THRESHOLD;
        boolean glare = contrast < CONTRAST_THRESHOLD || p2 > DARK_PERCENTILE_LIMIT;
        if (blurry) {
            warnings.add("Image may be blurry - hold the phone steady and retake, or choose a sharper photo.");
        }
        if (glare) {
            warnings.add("Washed-out contrast - possible glare or overexposure. Retake away from direct light or shadow.");
        }
        return new Result(blurScore, glareFraction, contrast, p2, mean, warnings, blurry, glare);
    }

    public static String summary(Result r) {
        if (r == null) {
            return "No image loaded.";
        }
        StringBuilder sb = new StringBuilder();
        if (r.usable) {
            sb.append("Quality looks usable for OCR.");
        } else {
            sb.append("Quality warning - review before relying on OCR:");
            for (String w : r.warnings) {
                sb.append("\n  - ").append(w);
            }
        }
        sb.append(String.format(Locale.US,
                "\nHeuristics: blur score %.0f (min %.0f), contrast %.0f (min %.0f), dark p2 %.0f, highlight share %.0f%%",
                r.blurScore, BLUR_THRESHOLD, r.contrast, CONTRAST_THRESHOLD, r.darkPercentile, r.glareFraction * 100f));
        return sb.toString();
    }
}

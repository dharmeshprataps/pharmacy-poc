package com.pharmacy.poc.scanner;

import android.graphics.Bitmap;
import android.graphics.Rect;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * On-device OCR using the BUNDLED ML Kit Latin text recognizer
 * (com.google.mlkit:text-recognition:16.0.1). No Play Services, no model
 * download, no network. The recognizer is created/closed per scan so the
 * model can be released and a running scan can be cancelled.
 *
 * ML Kit returns table cells as separate Text.Line items in column-ish reading
 * order; Text.Line.getBoundingBox() is what lets us rebuild rows. We keep the
 * original ML Kit blocks/lines/elements AND export line-level "blocks" plus
 * y-centre-clustered "rows". We never invent field values.
 */
public final class OcrEngine {

    public interface Listener {
        void onResult(Page page);

        void onFailure(String message);
    }

    /** Positioned text item (a line or an element). */
    public static final class TextItem {
        public final String text;
        public final Rect bbox;
        public final Float confidence;
        public final Float angle;
        public final List<TextItem> elements;

        TextItem(String text, Rect bbox, Float confidence, Float angle, List<TextItem> elements) {
            this.text = text == null ? "" : text;
            this.bbox = bbox == null ? new Rect(0, 0, 0, 0) : bbox;
            this.confidence = confidence;
            this.angle = angle;
            this.elements = elements == null ? Collections.<TextItem>emptyList() : elements;
        }
    }

    public static final class TextBlock {
        public final String text;
        public final Rect bbox;
        public final List<TextItem> lines;

        TextBlock(String text, Rect bbox, List<TextItem> lines) {
            this.text = text == null ? "" : text;
            this.bbox = bbox == null ? new Rect(0, 0, 0, 0) : bbox;
            this.lines = lines;
        }
    }

    /** Row candidate rebuilt by clustering line bounding boxes on their y-centres. */
    public static final class Row {
        public final int index;
        public final int top;
        public final int bottom;
        public final float yCenter;
        public final List<TextItem> cells;
        public final String text;

        Row(int index, int top, int bottom, float yCenter, List<TextItem> cells) {
            this.index = index;
            this.top = top;
            this.bottom = bottom;
            this.yCenter = yCenter;
            this.cells = cells;
            this.text = joinCells(cells);
        }
    }

    public static final class Page {
        public final int width;
        public final int height;
        public final List<TextBlock> textBlocks;
        /** Flat, line-level positioned text fragments sorted top-to-bottom then left-to-right. */
        public final List<TextItem> blocks;
        public final List<Row> rows;

        Page(int width, int height, List<TextBlock> textBlocks, List<TextItem> blocks, List<Row> rows) {
            this.width = width;
            this.height = height;
            this.textBlocks = textBlocks;
            this.blocks = blocks;
            this.rows = rows;
        }

        public int lineCount() {
            return blocks.size();
        }

        public int elementCount() {
            int n = 0;
            for (TextItem line : blocks) {
                n += line.elements.size();
            }
            return n;
        }
    }

    private TextRecognizer recognizer;
    private boolean cancelled;
    private int generation;

    /**
     * Start an OCR run. The listener is invoked on a binder/ML Kit thread; the
     * caller is responsible for posting to the UI thread. A newer call or
     * {@link #cancel()} makes the previous listener result get dropped silently.
     */
    public void recognize(Bitmap bitmap, final Listener listener) {
        cancelSilently();
        final int gen;
        synchronized (this) {
            generation++;
            gen = generation;
            cancelled = false;
            recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        }
        final InputImage image = InputImage.fromBitmap(bitmap, 0);
        final TextRecognizer active = recognizer;
        active.process(image)
                .addOnSuccessListener(result -> {
                    boolean stale;
                    synchronized (OcrEngine.this) {
                        stale = cancelled || gen != generation;
                        closeRecognizerLocked();
                    }
                    if (stale) {
                        return;
                    }
                    try {
                        listener.onResult(buildPage(result, bitmap.getWidth(), bitmap.getHeight()));
                    } catch (RuntimeException e) {
                        listener.onFailure("Could not build OCR page: " + e.getMessage());
                    }
                })
                .addOnFailureListener(e -> {
                    boolean stale;
                    synchronized (OcrEngine.this) {
                        stale = cancelled || gen != generation;
                        closeRecognizerLocked();
                    }
                    if (!stale) {
                        listener.onFailure(describeFailure(e));
                    }
                });
    }

    /** Cancel an in-flight scan. Closing the recognizer releases native resources; late results are dropped. */
    public void cancel() {
        synchronized (this) {
            cancelled = true;
            generation++;
            closeRecognizerLocked();
        }
    }

    private void cancelSilently() {
        synchronized (this) {
            cancelled = true;
            generation++;
            closeRecognizerLocked();
        }
    }

    private void closeRecognizerLocked() {
        if (recognizer != null) {
            try {
                recognizer.close();
            } catch (RuntimeException ignored) {
                // Already closed / processing failure while cancelling.
            }
            recognizer = null;
        }
    }

    private static String describeFailure(Exception e) {
        String msg = e.getMessage();
        if (msg == null || msg.trim().isEmpty()) {
            msg = e.getClass().getSimpleName();
        }
        return "On-device OCR failed: " + msg;
    }

    /** Build the exportable page model from the ML Kit result. Package-private for clarity. */
    static Page buildPage(Text result, int width, int height) {
        List<TextBlock> textBlocks = new ArrayList<>();
        List<TextItem> allLines = new ArrayList<>();
        for (Text.TextBlock block : result.getTextBlocks()) {
            List<TextItem> lines = new ArrayList<>();
            for (Text.Line line : block.getLines()) {
                List<TextItem> elements = new ArrayList<>();
                for (Text.Element element : line.getElements()) {
                    elements.add(new TextItem(element.getText(), element.getBoundingBox(), element.getConfidence(), null, null));
                }
                TextItem lineItem = new TextItem(line.getText(), line.getBoundingBox(), line.getConfidence(), line.getAngle(), elements);
                lines.add(lineItem);
                allLines.add(lineItem);
            }
            textBlocks.add(new TextBlock(block.getText(), block.getBoundingBox(), lines));
        }

        // Flat blocks: sort by y-centre then x so output is deterministic and row-friendly.
        List<TextItem> blocks = new ArrayList<>(allLines);
        Collections.sort(blocks, new Comparator<TextItem>() {
            @Override
            public int compare(TextItem a, TextItem b) {
                int c = Float.compare(centerY(a.bbox), centerY(b.bbox));
                if (c != 0) {
                    return c;
                }
                c = Integer.compare(a.bbox.left, b.bbox.left);
                if (c != 0) {
                    return c;
                }
                return Integer.compare(a.bbox.top, b.bbox.top);
            }
        });

        List<Row> rows = buildRows(allLines);
        return new Page(width, height, textBlocks, blocks, rows);
    }

    private static float centerY(Rect r) {
        return (r.top + r.bottom) / 2f;
    }

    /**
     * Reconstruct table rows from line bounding boxes: sort by y-centre, then
     * merge a line into an existing row when its vertical span overlaps the row
     * band by at least half of the smaller height. Cells are ordered by x.
     * This does NOT use result.getText() (ML Kit returns columns in reading order).
     */
    static List<Row> buildRows(List<TextItem> allLines) {
        List<TextItem> sorted = new ArrayList<>(allLines);
        Collections.sort(sorted, new Comparator<TextItem>() {
            @Override
            public int compare(TextItem a, TextItem b) {
                int c = Float.compare(centerY(a.bbox), centerY(b.bbox));
                if (c != 0) {
                    return c;
                }
                return Integer.compare(a.bbox.left, b.bbox.left);
            }
        });

        List<List<TextItem>> groups = new ArrayList<>();
        List<int[]> bands = new ArrayList<>(); // {top, bottom}
        for (TextItem item : sorted) {
            int top = item.bbox.top;
            int bottom = item.bbox.bottom;
            int found = -1;
            // Only the most recent few row bands can still accept a cell.
            for (int i = groups.size() - 1; i >= 0 && i >= groups.size() - 3; i--) {
                int[] band = bands.get(i);
                int overlap = Math.min(band[1], bottom) - Math.max(band[0], top);
                int minHeight = Math.min(band[1] - band[0], bottom - top);
                if (overlap > 0 && overlap * 2 >= Math.max(1, minHeight)) {
                    found = i;
                    break;
                }
            }
            if (found >= 0) {
                groups.get(found).add(item);
                int[] band = bands.get(found);
                band[0] = Math.min(band[0], top);
                band[1] = Math.max(band[1], bottom);
            } else {
                List<TextItem> g = new ArrayList<>();
                g.add(item);
                groups.add(g);
                bands.add(new int[]{top, bottom});
            }
        }

        // Sort rows top-to-bottom by their band top; cells left-to-right.
        List<Integer> order = new ArrayList<>();
        for (int i = 0; i < groups.size(); i++) {
            order.add(i);
        }
        Collections.sort(order, new Comparator<Integer>() {
            @Override
            public int compare(Integer a, Integer b) {
                int c = Integer.compare(bands.get(a)[0], bands.get(b)[0]);
                if (c != 0) {
                    return c;
                }
                return Integer.compare(bands.get(a)[1], bands.get(b)[1]);
            }
        });

        List<Row> rows = new ArrayList<>();
        int rowIndex = 0;
        for (Integer gi : order) {
            List<TextItem> cells = new ArrayList<>(groups.get(gi));
            Collections.sort(cells, new Comparator<TextItem>() {
                @Override
                public int compare(TextItem a, TextItem b) {
                    int c = Integer.compare(a.bbox.left, b.bbox.left);
                    if (c != 0) {
                        return c;
                    }
                    return Integer.compare(a.bbox.top, b.bbox.top);
                }
            });
            int[] band = bands.get(gi);
            float yc = (band[0] + band[1]) / 2f;
            rows.add(new Row(rowIndex, band[0], band[1], yc, Collections.unmodifiableList(cells)));
            rowIndex++;
        }
        return rows;
    }

    private static String joinCells(List<TextItem> cells) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < cells.size(); i++) {
            if (i > 0) {
                sb.append(" | ");
            }
            sb.append(cells.get(i).text.replace('\n', ' ').trim());
        }
        return sb.toString();
    }
}

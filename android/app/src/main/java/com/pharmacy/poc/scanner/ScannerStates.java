package com.pharmacy.poc.scanner;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * Plain-language copy and state sequence for the owner-directed Android UX
 * (task-50 / 19:00Z chemist-focused acceptance update for PUR-10 and PUR-11).
 *
 * The screen follows one simple sequence:
 *   1 Photo -> 2 Check -> 3 Read -> 4 Send (or save a copy for USB).
 * All primary user-facing wording lives here, with no protocol, payload, ID or
 * raw-quality jargon. Technical diagnostics stay behind the optional
 * "Diagnostic details" area in the activity and in the package JSON.
 *
 * Pure Java (no Android imports) so the state sequence and wording can be unit
 * tested on the JVM: app/src/test/java/com/pharmacy/poc/scanner/ScannerStatesTest.java
 */
public final class ScannerStates {
    private ScannerStates() {
    }

    public enum Step { PHOTO, CHECK, READ, SEND }

    // ---- Header / sequence
    public static final String APP_TITLE = "Scan supplier invoice";
    public static final String APP_SUBTITLE = "Works offline. Photos and text stay on this phone until you send them.";
    public static final String PRIVACY_LINE = "No online login. The bundled text reader works without internet; the shop decides when to send.";

    public static Step stepFor(boolean hasPhoto, boolean reading, boolean readComplete) {
        if (!hasPhoto) {
            return Step.PHOTO;
        }
        if (reading) {
            return Step.READ;
        }
        if (readComplete) {
            return Step.SEND;
        }
        return Step.CHECK;
    }

    public static String stepText(Step step) {
        switch (step) {
            case PHOTO:
                return "Step 1 of 4 — Add a photo of the invoice.";
            case CHECK:
                return "Step 2 of 4 — Check the photo, then read the invoice.";
            case READ:
                return "Step 3 of 4 — Reading the invoice on this phone…";
            default:
                return "Step 4 of 4 — Invoice read. Review, then send or save a copy.";
        }
    }

    public static String stepChip(int index) {
        switch (index) {
            case 1:
                return "1 Photo";
            case 2:
                return "2 Check";
            case 3:
                return "3 Read";
            default:
                return "4 Send";
        }
    }

    // ---- Photo guidance
    public static final String QUALITY_CLEAR = "Photo looks clear — ready to read.";
    public static final String BLUR_ADVICE = "Photo is blurry — retake";
    public static final String GLARE_ADVICE = "Glare detected — move away from light";

    /** Prominent plain guidance; empty list means the photo looks clear. */
    public static List<String> qualityAdvice(boolean blurry, boolean glare) {
        if (!blurry && !glare) {
            return Collections.emptyList();
        }
        List<String> out = new ArrayList<>();
        if (blurry) {
            out.add(BLUR_ADVICE);
        }
        if (glare) {
            out.add(GLARE_ADVICE);
        }
        return out;
    }

    public static String qualityHints(boolean blurry, boolean glare) {
        if (!blurry && !glare) {
            return "You can read the text now.";
        }
        StringBuilder sb = new StringBuilder();
        if (blurry) {
            sb.append("Hold the phone steady and keep the whole bill in view.");
        }
        if (glare) {
            if (sb.length() > 0) {
                sb.append(' ');
            }
            sb.append("Avoid direct sunlight, lamps or shadows on the bill.");
        }
        sb.append(" You can still read the text if it looks readable.");
        return sb.toString();
    }

    // ---- Result states
    public static final String AWAITING_TITLE = "Invoice read — awaiting verification";
    public static final String AWAITING_BODY = "Office staff must check the product, batch, expiry, quantity, price and tax on the store computer before anything is posted to stock. Nothing is posted from this phone.";
    public static final String SENT_TITLE = "Sent — received for desktop review";
    public static final String SENT_BODY = "The store computer has received this invoice. Office staff will verify the rows before anything is posted to stock.";
    public static final String ROWS_TOGGLE_SHOW = "See what was read";
    public static final String ROWS_TOGGLE_HIDE = "Hide what was read";

    public static String awaitingSummary(int rows) {
        return rows + (rows == 1 ? " text row recognised" : " text rows recognised") + " · saved on this phone";
    }

    public static String sentLine(String when) {
        return "Sent " + when + " — received for desktop review";
    }

    // ---- Transfer state
    public static String transferHeadline(boolean paired, int waiting, int needsAttention, int sentRecent, boolean sending) {
        if (sending) {
            return "Sending invoice to the store computer…";
        }
        if (needsAttention > 0) {
            return "Needs attention — " + needsAttention + (needsAttention == 1 ? " invoice" : " invoices") + " still saved on this phone";
        }
        if (waiting > 0 && paired) {
            return "Connected — " + waiting + (waiting == 1 ? " invoice" : " invoices") + " waiting to send";
        }
        if (waiting > 0) {
            return waiting + (waiting == 1 ? " invoice" : " invoices") + " saved on this phone — pair the computer to send";
        }
        if (sentRecent > 0) {
            return "Sent — received for desktop review";
        }
        if (paired) {
            return "Connected — nothing waiting to send";
        }
        return "Not connected yet — pair the store computer to send";
    }

    public static String pendingStatus(boolean authError, boolean failed, boolean sending) {
        if (sending) {
            return "Sending…";
        }
        if (authError) {
            return "Needs attention — pair the computer again";
        }
        if (failed) {
            return "Needs attention — could not send";
        }
        return "Waiting to send";
    }

    public static String emptyPendingText(boolean paired) {
        return paired
                ? "Nothing waiting to send. Read a new invoice when you have one."
                : "Nothing waiting to send. Pair the store computer once so this phone can send invoices.";
    }

    public static String retryHint() {
        return "The invoice is still saved on this phone. Check the phone and computer are on the same Wi-Fi or hotspot, then try again.";
    }

    // ---- Pairing
    /**
     * These labels match the actual Pharmacy POC host UI (main 7cdbc05):
     * nav "Invoice scanner" -> tab "Devices & pairing" -> panel "Pair a shop
     * Android phone" -> button "Generate pairing code". The host shows only the
     * PORT, never the PC's LAN address, so the instructions tell the user to ask
     * the operator for the local address and add the port shown on that screen.
     */
    public static List<String> pairSteps() {
        return Arrays.asList(
                "1. On the store computer, open Pharmacy POC, then Invoice scanner → Devices & pairing.",
                "2. Under “Pair a shop Android phone”, choose Generate pairing code. A one-time 8-character code appears for 5 minutes.",
                "3. Type that code into this phone and tap Pair phone.",
                "4. For the address, ask the computer operator for this computer’s local address — the pairing screen shows the port to add after it."
        );
    }

    public static final String CODE_FIELD_HINT = "8-character code from the computer";
    public static final String ADDRESS_FIELD_HINT = "Store computer address (for example 192.168.1.20:4310)";
    public static final String PAIR_ADDRESS_HINT = "Ask the operator for this computer’s local address. The pairing screen shows the port number to add after it, for example 192.168.1.20:4310.";
    public static final String PAIR_BUTTON = "Pair phone";
    public static final String PAIR_BUTTON_BUSY = "Pairing…";
    public static final String FORGET_BUTTON = "Forget this computer";

    public static String pairedHeadline(String storeName) {
        if (storeName != null && !storeName.trim().isEmpty()) {
            return "Connected to " + storeName.trim();
        }
        return "Connected to the store computer";
    }

    public static String pairedDetail(String deviceName, String storeName) {
        String base = "Paired as “" + deviceName + "”";
        if (storeName == null || storeName.trim().isEmpty()) {
            base += ". The shop name is shown on the computer’s Invoice scanner screen.";
        } else {
            base += ".";
        }
        return base;
    }

    // ---- Local file / USB fallback
    public static final String USB_TITLE = "No connection? Save a copy for USB";
    /*
     * The host's desktop file-import control is a recorded host follow-up (POST
     * /api/ocr/import exists, but the scanner screen has no "Import file" button
     * at main 7cdbc05). The fallback therefore does NOT name a PC control; it
     * tells the user to hand the file to office staff for import on the store
     * computer and explains the review/dedupe rule.
     */
    public static final String USB_BODY = "Save the invoice file to this phone, copy it to a USB stick, then hand it to office staff to import on the store computer. An imported invoice still needs the same review and is added only once.";
    public static final String USB_BUTTON = "Save invoice for USB";
    public static final String USB_PHONE_BUTTON = "Save copies on this phone";

    public static String savedForUsb(int count) {
        return count == 1
                ? "Invoice file saved. Copy it to a USB stick and hand it to office staff to import on the store computer. An imported invoice still needs the same review."
                : count + " invoice files saved. Copy them to a USB stick and hand them to office staff to import on the store computer. An imported invoice still needs the same review.";
    }

    public static String savedOnPhone(int count) {
        return count == 1
                ? "Copy saved on this phone. On a real phone, use “Save invoice for USB” to choose where to put it."
                : count + " copies saved on this phone. On a real phone, use “Save invoice for USB” to choose where to put them.";
    }

    // ---- Diagnostics
    public static final String DIAGNOSTICS_SHOW = "Diagnostic details (support)";
    public static final String DIAGNOSTICS_HIDE = "Hide diagnostic details";
}

package com.pharmacy.poc.scanner;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * JVM unit tests for the owner-directed scanner UX wording and state sequence
 * (task-50 / PUR-10 + PUR-11 chemist-focused acceptance criteria).
 * Run: cd android && ./gradlew testDebugUnitTest
 */
public class ScannerStatesTest {

    @Test
    public void followsTheFourStepSequence() {
        assertEquals(ScannerStates.Step.PHOTO, ScannerStates.stepFor(false, false, false));
        assertEquals(ScannerStates.Step.CHECK, ScannerStates.stepFor(true, false, false));
        assertEquals(ScannerStates.Step.READ, ScannerStates.stepFor(true, true, false));
        assertEquals(ScannerStates.Step.SEND, ScannerStates.stepFor(true, false, true));
        // A finished read is not shown as still reading.
        assertEquals(ScannerStates.Step.SEND, ScannerStates.stepFor(true, false, true));
        assertTrue(ScannerStates.stepText(ScannerStates.Step.PHOTO).startsWith("Step 1 of 4 — "));
        assertTrue(ScannerStates.stepText(ScannerStates.Step.CHECK).startsWith("Step 2 of 4 — "));
        assertTrue(ScannerStates.stepText(ScannerStates.Step.READ).startsWith("Step 3 of 4 — "));
        assertTrue(ScannerStates.stepText(ScannerStates.Step.SEND).startsWith("Step 4 of 4 — "));
        assertEquals("1 Photo", ScannerStates.stepChip(1));
        assertEquals("2 Check", ScannerStates.stepChip(2));
        assertEquals("3 Read", ScannerStates.stepChip(3));
        assertEquals("4 Send", ScannerStates.stepChip(4));
    }

    @Test
    public void plainQualityGuidanceCoversBlurGlareAndClear() {
        assertTrue(ScannerStates.qualityAdvice(false, false).isEmpty());
        assertEquals(ScannerStates.QUALITY_CLEAR, "Photo looks clear — ready to read.");

        List<String> blur = ScannerStates.qualityAdvice(true, false);
        assertEquals(1, blur.size());
        assertEquals("Photo is blurry — retake", blur.get(0));

        List<String> glare = ScannerStates.qualityAdvice(false, true);
        assertEquals(1, glare.size());
        assertEquals("Glare detected — move away from light", glare.get(0));

        List<String> both = ScannerStates.qualityAdvice(true, true);
        assertEquals(Arrays.asList("Photo is blurry — retake", "Glare detected — move away from light"), both);

        // Hints are short, actionable and never claim the photo is unusable.
        assertTrue(ScannerStates.qualityHints(true, true).contains("Hold the phone steady"));
        assertTrue(ScannerStates.qualityHints(true, true).contains("Avoid direct sunlight"));
        assertTrue(ScannerStates.qualityHints(true, false).contains("You can still read the text"));
        assertFalse(ScannerStates.qualityHints(false, false).isEmpty());
    }

    @Test
    public void explainsThatRowsAreAwaitingVerificationAndNotPosted() {
        assertTrue(ScannerStates.AWAITING_TITLE.contains("awaiting verification"));
        assertTrue(ScannerStates.AWAITING_BODY.contains("Office staff must check"));
        assertTrue(ScannerStates.AWAITING_BODY.contains("store computer"));
        assertTrue(ScannerStates.AWAITING_BODY.contains("Nothing is posted from this phone"));
        assertEquals("10 text rows recognised · saved on this phone", ScannerStates.awaitingSummary(10));
        assertEquals("1 text row recognised · saved on this phone", ScannerStates.awaitingSummary(1));
        assertTrue(ScannerStates.SENT_TITLE.contains("received for desktop review"));
        assertTrue(ScannerStates.SENT_BODY.contains("verify the rows"));
        assertTrue(ScannerStates.sentLine("23:15").contains("received for desktop review"));
    }

    @Test
    public void transferStatusCoversConnectedQueuedSendingSentAndNeedsAttention() {
        assertEquals("Not connected yet — pair the store computer to send",
                ScannerStates.transferHeadline(false, 0, 0, 0, false));
        assertEquals("2 invoices saved on this phone — pair the computer to send",
                ScannerStates.transferHeadline(false, 2, 0, 0, false));
        assertEquals("Connected — 1 invoice waiting to send",
                ScannerStates.transferHeadline(true, 1, 0, 0, false));
        assertEquals("Connected — nothing waiting to send",
                ScannerStates.transferHeadline(true, 0, 0, 0, false));
        assertEquals("Sending invoice to the store computer…",
                ScannerStates.transferHeadline(true, 1, 0, 0, true));
        assertEquals("Sent — received for desktop review",
                ScannerStates.transferHeadline(true, 0, 0, 1, false));
        assertTrue(ScannerStates.transferHeadline(true, 1, 1, 0, false).startsWith("Needs attention — 1 invoice"));

        assertEquals("Waiting to send", ScannerStates.pendingStatus(false, false, false));
        assertEquals("Sending…", ScannerStates.pendingStatus(false, false, true));
        assertEquals("Needs attention — pair the computer again", ScannerStates.pendingStatus(true, false, false));
        assertEquals("Needs attention — could not send", ScannerStates.pendingStatus(false, true, false));
        assertTrue(ScannerStates.retryHint().contains("still saved on this phone"));
        assertTrue(ScannerStates.retryHint().contains("Wi-Fi or hotspot"));
    }

    @Test
    public void pairingDirectionsAreReadableStepByStepAndShowShopAndDeviceNames() {
        // These must match the real host UI: Invoice scanner -> Devices & pairing ->
        // Pair a shop Android phone -> Generate pairing code. The host shows only
        // the PORT; it never displays the PC's LAN address.
        List<String> steps = ScannerStates.pairSteps();
        assertEquals(4, steps.size());
        assertTrue(steps.get(0).contains("Pharmacy POC"));
        assertTrue(steps.get(0).contains("Invoice scanner → Devices & pairing"));
        assertTrue(steps.get(1).contains("Pair a shop Android phone"));
        assertTrue(steps.get(1).contains("Generate pairing code"));
        assertTrue(steps.get(1).contains("8-character code"));
        assertTrue(steps.get(1).contains("5 minutes"));
        assertTrue(steps.get(2).contains("Pair phone"));
        assertTrue(steps.get(3).contains("operator"));
        assertTrue(steps.get(3).contains("local address"));
        assertTrue(steps.get(3).contains("port"));
        String allSteps = String.join("\n", steps).toLowerCase();
        // Guard against the old, false host labels / address promise coming back.
        assertFalse("old host label 'Scanner → Pair a phone' must not return: " + allSteps, allSteps.contains("scanner → pair a phone"));
        assertFalse("steps must not claim the LAN address is shown on the host", allSteps.contains("address is shown"));
        assertFalse("steps must not name a nonexistent 'Import file' control", allSteps.contains("import file"));
        assertTrue(ScannerStates.PAIR_ADDRESS_HINT.contains("Ask the operator"));
        assertTrue(ScannerStates.PAIR_ADDRESS_HINT.contains("port"));
        assertFalse(ScannerStates.PAIR_ADDRESS_HINT.toLowerCase().contains("shown on the computer’s pair a phone screen"));

        assertEquals("Connected to Sunrise Demo Pharmacy", ScannerStates.pairedHeadline("Sunrise Demo Pharmacy"));
        assertEquals("Connected to the store computer", ScannerStates.pairedHeadline(""));
        assertEquals("Connected to the store computer", ScannerStates.pairedHeadline(null));
        assertTrue(ScannerStates.pairedDetail("Pharmacy Scanner (Pixel 6)", "Sunrise Demo Pharmacy")
                .contains("Paired as “Pharmacy Scanner (Pixel 6)”"));
        assertTrue(ScannerStates.pairedDetail("Pharmacy Scanner (Pixel 6)", "")
                .contains("shop name is shown on the computer’s Invoice scanner screen"));
        assertTrue(ScannerStates.FORGET_BUTTON.equals("Forget this computer"));
    }

    @Test
    public void localFileUsbFallbackExplainsWhatToDoAndImportIsReviewed() {
        assertTrue(ScannerStates.USB_TITLE.contains("USB"));
        assertTrue(ScannerStates.USB_BODY.contains("USB stick"));
        // The host has no desktop "Import file" control at main 7cdbc05, so the
        // fallback must hand the file to office staff rather than point at one.
        assertTrue(ScannerStates.USB_BODY.contains("hand it to office staff"));
        assertTrue(ScannerStates.USB_BODY.contains("import on the store computer"));
        assertTrue(ScannerStates.USB_BODY.contains("same review"));
        assertTrue(ScannerStates.USB_BODY.contains("added only once"));
        assertFalse(ScannerStates.USB_BODY.contains("Import file"));
        assertFalse(ScannerStates.USB_BODY.contains("Scanner →"));
        String one = ScannerStates.savedForUsb(1);
        assertTrue(one.startsWith("Invoice file saved."));
        assertTrue(one.contains("USB stick"));
        assertTrue(one.contains("office staff"));
        assertTrue(one.contains("same review"));
        String two = ScannerStates.savedForUsb(2);
        assertTrue(two.startsWith("2 invoice files saved."));
        assertFalse(two.contains("Import file"));
        assertFalse(ScannerStates.savedOnPhone(1).isEmpty());
    }

    @Test
    public void primaryCopyHasNoProtocolPayloadOrRawMetricJargon() {
        List<String> primary = new ArrayList<>();
        primary.add(ScannerStates.APP_TITLE);
        primary.add(ScannerStates.APP_SUBTITLE);
        primary.add(ScannerStates.PRIVACY_LINE);
        for (ScannerStates.Step s : ScannerStates.Step.values()) {
            primary.add(ScannerStates.stepText(s));
        }
        for (int i = 1; i <= 4; i++) {
            primary.add(ScannerStates.stepChip(i));
        }
        primary.add(ScannerStates.QUALITY_CLEAR);
        primary.addAll(ScannerStates.qualityAdvice(true, true));
        primary.add(ScannerStates.qualityHints(true, true));
        primary.add(ScannerStates.qualityHints(false, false));
        primary.add(ScannerStates.AWAITING_TITLE);
        primary.add(ScannerStates.AWAITING_BODY);
        primary.add(ScannerStates.awaitingSummary(3));
        primary.add(ScannerStates.SENT_TITLE);
        primary.add(ScannerStates.SENT_BODY);
        primary.add(ScannerStates.sentLine("23:15"));
        primary.add(ScannerStates.transferHeadline(false, 2, 0, 0, false));
        primary.add(ScannerStates.transferHeadline(true, 1, 0, 0, false));
        primary.add(ScannerStates.transferHeadline(true, 1, 1, 0, false));
        primary.add(ScannerStates.transferHeadline(true, 0, 0, 1, false));
        primary.add(ScannerStates.transferHeadline(true, 1, 0, 0, true));
        primary.add(ScannerStates.transferHeadline(true, 0, 0, 0, false));
        primary.add(ScannerStates.pendingStatus(true, true, true));
        primary.add(ScannerStates.pendingStatus(false, true, false));
        primary.add(ScannerStates.pendingStatus(false, false, false));
        primary.add(ScannerStates.retryHint());
        primary.addAll(ScannerStates.pairSteps());
        primary.add(ScannerStates.CODE_FIELD_HINT);
        primary.add(ScannerStates.ADDRESS_FIELD_HINT);
        primary.add(ScannerStates.PAIR_ADDRESS_HINT);
        primary.add(ScannerStates.pairedHeadline("Sunrise Demo Pharmacy"));
        primary.add(ScannerStates.pairedDetail("Pharmacy Scanner (Pixel 6)", "Sunrise Demo Pharmacy"));
        primary.add(ScannerStates.USB_TITLE);
        primary.add(ScannerStates.USB_BODY);
        primary.add(ScannerStates.savedForUsb(1));
        primary.add(ScannerStates.savedOnPhone(1));

        // Raw IDs, payload words, protocol words and raw quality metrics belong
        // behind "Diagnostic details", never in the primary guidance.
        List<String> forbidden = Arrays.asList(
                "api", "bearer", "token", "json", "http", "url", "endpoint", "scanid", "bbox",
                "heuristic", "ocr", "sha256", "jpeg", "base64", "blur score", "contrast"
        );
        for (String text : primary) {
            String lower = text.toLowerCase();
            for (String word : forbidden) {
                assertFalse("primary copy must not contain '" + word + "': " + text, lower.contains(word));
            }
        }
    }
}

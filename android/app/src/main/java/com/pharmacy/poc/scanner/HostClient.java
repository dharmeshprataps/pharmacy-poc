package com.pharmacy.poc.scanner;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Minimal HTTP client for the local Pharmacy POC host:
 *   POST /api/devices/pair   {code, name}            -> {deviceId, token, ...}
 *   POST /api/ocr/scans      package JSON + Bearer   -> {scanId, status, issues, ...}
 *
 * The host is the store PC on the local Wi-Fi/LAN. To keep the scanner off the
 * public internet, only loopback / RFC1918 / link-local numeric hosts and
 * `localhost` are accepted (10.0.2.2 is the Android-emulator alias for the host
 * machine and is allowed because it is in 10/8).
 *
 * Plain HTTP is used on the LAN because the POC host is offline-first and has no
 * TLS certificate; the Bearer token is sent only to that private address and is
 * stored app-privately. Never log the token.
 */
public final class HostClient {
    private static final int PAIR_CONNECT_MS = 8000;
    private static final int PAIR_READ_MS = 20000;
    private static final int UPLOAD_CONNECT_MS = 8000;
    private static final int UPLOAD_READ_MS = 120000;

    public static final class HostException extends Exception {
        public final String code;
        public final int httpStatus;
        public final boolean unauthorized;

        HostException(String code, String message, int httpStatus, boolean unauthorized) {
            super(message);
            this.code = code == null ? "" : code;
            this.httpStatus = httpStatus;
            this.unauthorized = unauthorized;
        }
    }

    public static final class Pairing {
        public final String deviceId;
        public final String token;
        public final String storeId;
        public final String deviceName;
        /** Optional shop name if the host includes it in the pairing response (not guaranteed). */
        public final String storeName;

        Pairing(String deviceId, String token, String storeId, String deviceName, String storeName) {
            this.deviceId = deviceId;
            this.token = token;
            this.storeId = storeId;
            this.deviceName = deviceName;
            this.storeName = storeName == null ? "" : storeName;
        }
    }

    public static final class UploadResult {
        public final String scanId;
        public final String status;
        public final boolean duplicate;
        public final String raw;

        UploadResult(String scanId, String status, boolean duplicate, String raw) {
            this.scanId = scanId;
            this.status = status;
            this.duplicate = duplicate;
            this.raw = raw;
        }
    }

    private static final class HttpResult {
        final int status;
        final String body;

        HttpResult(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private HostClient() {
    }

    // ------------------------------------------------------------------ address validation

    /**
     * Normalise user input to "http(s)://<private-host>[:port]" and reject
     * public internet hosts, credentials, paths and query strings.
     */
    public static String normalizeBaseUrl(String raw) throws HostException {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) {
            throw invalid("Enter the store computer’s address, for example 192.168.1.20:4310.");
        }
        if (!s.contains("://")) {
            s = "http://" + s;
        }
        URI uri;
        try {
            uri = new URI(s);
        } catch (URISyntaxException e) {
            throw invalid("That doesn’t look like the computer’s address. It should look like 192.168.1.20:4310.");
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) {
            throw invalid("Enter the computer’s local address and port, for example 192.168.1.20:4310. Ask the operator for the local address — the pairing screen shows the port.");
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty()) {
            throw invalid("That doesn’t look like the computer’s address. It should look like 192.168.1.20:4310.");
        }
        if (!isLocalHost(host)) {
            throw new HostException("HOST_NOT_LOCAL",
                    "For safety, this phone only connects to a computer on your local Wi-Fi or hotspot. "
                            + "Check that the address is a local one, or use 10.0.2.2 when testing on this emulator.", 0, false);
        }
        if (uri.getUserInfo() != null) {
            throw invalid("Remove the username and password from the address.");
        }
        if (uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw invalid("Enter only the computer’s address and port, for example 192.168.1.20:4310.");
        }
        String path = uri.getPath();
        if (path != null && !path.isEmpty() && !path.equals("/")) {
            throw invalid("Enter only the computer’s address and port, for example 192.168.1.20:4310.");
        }
        String authority = uri.getRawAuthority();
        if (authority == null || authority.isEmpty()) {
            authority = host;
        }
        return scheme + "://" + authority;
    }

    public static boolean isLocalHost(String host) {
        if (host == null) {
            return false;
        }
        String h = host.trim().toLowerCase(Locale.ROOT);
        if (h.equals("localhost") || h.equals("[::1]") || h.equals("::1")) {
            return true;
        }
        if (h.startsWith("[") || h.endsWith("]")) {
            return false;
        }
        String[] parts = h.split("\\.", -1);
        if (parts.length != 4) {
            return false;
        }
        int[] v = new int[4];
        for (int i = 0; i < 4; i++) {
            String p = parts[i];
            if (p.isEmpty() || p.length() > 3) {
                return false;
            }
            for (int j = 0; j < p.length(); j++) {
                if (!Character.isDigit(p.charAt(j))) {
                    return false;
                }
            }
            try {
                v[i] = Integer.parseInt(p);
            } catch (NumberFormatException e) {
                return false;
            }
            if (v[i] < 0 || v[i] > 255) {
                return false;
            }
        }
        return v[0] == 127
                || v[0] == 10
                || (v[0] == 192 && v[1] == 168)
                || (v[0] == 172 && v[1] >= 16 && v[1] <= 31)
                || (v[0] == 169 && v[1] == 254);
    }

    private static HostException invalid(String message) {
        return new HostException("HOST_INVALID", message, 0, false);
    }

    // ------------------------------------------------------------------ API calls

    public static Pairing pair(String baseUrl, String code, String name) throws HostException, IOException {
        JSONObject body = new JSONObject();
        try {
            body.put("code", code);
            body.put("name", name);
        } catch (JSONException e) {
            throw new IOException("Could not build pairing request", e);
        }
        HttpResult r = postJson(baseUrl + "/api/devices/pair", null, body.toString(), PAIR_CONNECT_MS, PAIR_READ_MS);
        if (r.status >= 200 && r.status < 300) {
            JSONObject o = parseObject(r.body);
            String deviceId = o.optString("deviceId", "");
            String token = o.optString("token", "");
            if (deviceId.isEmpty() || token.isEmpty()) {
                throw new HostException("PAIR_RESPONSE",
                        "The store computer didn’t finish pairing. Check that Pharmacy POC is open on the computer and try again.", r.status, false);
            }
            return new Pairing(deviceId, token, o.optString("storeId", ""), o.optString("deviceName", ""), o.optString("storeName", ""));
        }
        String errCode = errorCode(r.body);
        String serverMsg = errorMessage(r.body);
        throw new HostException(errCode, pairingMessage(errCode, serverMsg, r.status), r.status, false);
    }

    /**
     * Best-effort shop name from the store computer's public setup status (no login
     * needed). Returns "" when unavailable; the app still shows the paired device name
     * and tells the user the shop name is on the computer's Scanner screen.
     */
    public static String fetchStoreName(String baseUrl) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(baseUrl + "/api/setup/status").openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(6000);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Connection", "close");
            int status = conn.getResponseCode();
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String body = in == null ? "" : readStream(in);
            JSONObject o = parseObject(body);
            return o.optString("storeName", "");
        } catch (Exception e) {
            return "";
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    public static UploadResult uploadScan(String baseUrl, String token, String packageJson) throws HostException, IOException {
        HttpResult r = postJson(baseUrl + "/api/ocr/scans", token, packageJson, UPLOAD_CONNECT_MS, UPLOAD_READ_MS);
        if (r.status >= 200 && r.status < 300) {
            JSONObject o = parseObject(r.body);
            return new UploadResult(o.optString("scanId", ""), o.optString("status", "received"),
                    o.optBoolean("duplicate", false), r.body);
        }
        String errCode = errorCode(r.body);
        String serverMsg = errorMessage(r.body);
        boolean unauthorized = r.status == 401 || r.status == 403
                || "INVALID_DEVICE_TOKEN".equals(errCode) || "DEVICE_REVOKED".equals(errCode);
        String message;
        if ("DEVICE_REVOKED".equals(errCode)) {
            message = "This phone was removed on the store computer. Pair again with a new code — your invoice is still saved on this phone.";
        } else if (unauthorized) {
            message = "The store computer didn’t accept this phone. Pair again with a new code — your invoice is still saved on this phone.";
        } else if ("SCAN_ID_CONFLICT".equals(errCode)) {
            message = "The store computer already has a different invoice with the same reference. It is still saved on this phone; save a copy for USB.";
        } else if ("VALIDATION_ERROR".equals(errCode)) {
            message = "The store computer couldn’t read this invoice file. It is still saved on this phone; save a copy for USB and tell your support contact.";
        } else if (r.status >= 500) {
            message = "The store computer is busy right now. Your invoice is still saved on this phone — try again in a moment.";
        } else if (!serverMsg.isEmpty()) {
            message = serverMsg;
        } else {
            message = "The invoice couldn’t be sent. It is still saved on this phone — try again.";
        }
        throw new HostException(errCode, message, r.status, unauthorized);
    }

    private static String pairingMessage(String code, String serverMsg, int status) {
        switch (code) {
            case "PAIRING_CODE_INVALID":
                return "That code isn’t right. Check the 8 characters shown on the computer and try again.";
            case "PAIRING_CODE_EXPIRED":
                return "That code has expired. Ask the computer to show a new code — codes last 5 minutes.";
            case "PAIRING_CODE_USED":
                return "That code has already been used. Ask the computer for a new code.";
            default:
                if (status == 404) {
                    return "This computer doesn’t seem to be showing the pairing screen. Open Pharmacy POC on the computer, then Invoice scanner → Devices & pairing, and try again.";
                }
                if (status == 410) {
                    return "That code has expired. Ask the computer to show a new code — codes last 5 minutes.";
                }
                if (status == 409) {
                    return "That code has already been used. Ask the computer for a new code.";
                }
                if (status == 400 && (serverMsg.toLowerCase(Locale.ROOT).contains("code"))) {
                    return "That code isn’t right. Check the 8 characters shown on the computer and try again.";
                }
                if (!serverMsg.isEmpty() && status < 500) {
                    return serverMsg;
                }
                return "Couldn’t pair with the store computer. Check the code and address, then try again.";
        }
    }

    public static String friendlyNetworkError(IOException e) {
        if (e instanceof SocketTimeoutException) {
            return "The store computer didn’t answer in time. Check the phone and computer are on the same Wi-Fi or hotspot, then try again. The invoice is still saved on this phone.";
        }
        if (e instanceof ConnectException) {
            return "Can’t reach the store computer. Check the phone and computer are on the same Wi-Fi or hotspot and that Pharmacy POC is open, then try again. The invoice is still saved on this phone.";
        }
        if (e instanceof UnknownHostException) {
            return "Can’t find the store computer. Check the local address from the computer operator and the port shown on the pairing screen. The invoice is still saved on this phone.";
        }
        return "Couldn’t reach the store computer. Check the Wi-Fi or hotspot and that Pharmacy POC is open, then try again. The invoice is still saved on this phone.";
    }

    private static HttpResult postJson(String url, String bearer, String body, int connectMs, int readMs) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(connectMs);
            conn.setReadTimeout(readMs);
            conn.setDoOutput(true);
            conn.setUseCaches(false);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Connection", "close");
            if (bearer != null && !bearer.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearer);
            }
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(bytes);
                out.flush();
            }
            int status = conn.getResponseCode();
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = in == null ? "" : readStream(in);
            return new HttpResult(status, text);
        } finally {
            conn.disconnect();
        }
    }

    private static String readStream(InputStream in) throws IOException {
        try (InputStream stream = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            int total = 0;
            while ((n = stream.read(buf)) > 0) {
                total += n;
                if (total > 2 * 1024 * 1024) {
                    break;
                }
                out.write(buf, 0, n);
            }
            return out.toString("UTF-8");
        }
    }

    private static JSONObject parseObject(String body) {
        try {
            return new JSONObject(body == null ? "" : body);
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    private static String errorCode(String body) {
        JSONObject o = parseObject(body);
        JSONObject err = o.optJSONObject("error");
        if (err != null) {
            return err.optString("code", "");
        }
        return o.optString("code", "");
    }

    private static String errorMessage(String body) {
        JSONObject o = parseObject(body);
        JSONObject err = o.optJSONObject("error");
        if (err != null) {
            return err.optString("message", "");
        }
        return o.optString("message", "");
    }
}

package org.harekrishnavizag.drm;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.view.WindowManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * What DRM's web pages can ask the phone to do, as window.Capacitor.Plugins.DrmPhone
 * (see client/src/lib/phone-app.ts):
 *   getInfo, link, unlink, signIn, signOut, requestPermissions, call, syncNow, findRecording,
 *   openAllFilesSettings, openBatterySettings, openAppSettings.
 */
@CapacitorPlugin(
    name = "DrmPhone",
    permissions = {
        @Permission(alias = "phone", strings = { Manifest.permission.CALL_PHONE, Manifest.permission.READ_CALL_LOG, Manifest.permission.READ_PHONE_STATE }),
        @Permission(alias = "audio", strings = { Manifest.permission.READ_MEDIA_AUDIO }),
        @Permission(alias = "storage", strings = { Manifest.permission.READ_EXTERNAL_STORAGE }),
        // Android 13+: the "who is calling" notification (app 1.0.5).
        @Permission(alias = "notify", strings = { Manifest.permission.POST_NOTIFICATIONS }),
        // Automatic visits (app 1.1.0): where the phone is, then location "all the time" (asked second, as Android requires).
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }),
        @Permission(alias = "background", strings = { Manifest.permission.ACCESS_BACKGROUND_LOCATION }),
    }
)
public class DrmPhonePlugin extends Plugin {

    private Context ctx() {
        return getContext().getApplicationContext();
    }

    private JSObject info() {
        Context ctx = ctx();
        Store s = new Store(ctx);
        JSObject o = new JSObject();
        o.put("installId", s.installId());
        o.put("linked", s.isLinked());
        o.put("deviceId", s.deviceId());
        o.put("userId", s.userId());
        o.put("baseUrl", s.baseUrl());
        o.put("manufacturer", Build.MANUFACTURER);
        o.put("model", Build.MODEL);
        o.put("androidVersion", Build.VERSION.RELEASE);
        o.put("appVersion", CallSync.appVersion(ctx));
        o.put("dialer", CallSync.dialer(ctx));
        try {
            o.put("permissions", JSObject.fromJSONObject(CallSync.status(ctx, s)));
        } catch (Exception e) {
            o.put("permissions", new JSObject());
        }
        o.put("lastSyncAt", s.lastSyncAt());
        o.put("lastError", s.lastError());
        o.put("pendingRecordings", s.pending().length());
        o.put("recordingsFolder", s.lastFolder());
        return o;
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        call.resolve(info());
    }

    /** DRM, signed in, hands the phone its key: { baseUrl, deviceId, deviceKey, userId }. */
    @PluginMethod
    public void link(PluginCall call) {
        String base = call.getString("baseUrl");
        String key = call.getString("deviceKey");
        if (base == null || key == null) {
            call.reject("baseUrl and deviceKey are needed");
            return;
        }
        Store s = new Store(ctx());
        s.link(base, call.getString("deviceId"), key, call.getString("userId"));
        SyncWorker.schedule(ctx());
        SyncWorker.soon(ctx(), "drm-sync-link", 1);
        call.resolve(info());
    }

    /**
     * A fresh DRM login for whoever this phone is linked to: { token, user }.
     *
     * The login DRM keeps in the WebView is not always written to disk before
     * the app is closed, so callers were asked to sign in every time they opened
     * it. The phone's key is kept here, safely, so the app signs back in with it.
     */
    @PluginMethod
    public void signIn(PluginCall call) {
        Store s = new Store(ctx());
        if (!s.isLinked()) {
            call.reject("not linked");
            return;
        }
        new Thread(() -> {
            try {
                org.json.JSONObject r = new Api(s.baseUrl(), s.deviceKey()).post("/api/app/session", new org.json.JSONObject());
                call.resolve(JSObject.fromJSONObject(r));
            } catch (Api.HttpError e) {
                if (e.code == 401) s.unlink();
                call.reject(e.getMessage());
            } catch (Exception e) {
                call.reject("offline");
            }
        }).start();
    }

    /** The caller signed out: this phone's key stops working, here and in DRM. */
    @PluginMethod
    public void signOut(PluginCall call) {
        Store s = new Store(ctx());
        if (!s.isLinked()) {
            call.resolve(info());
            return;
        }
        String base = s.baseUrl();
        String key = s.deviceKey();
        s.unlink();
        new Thread(() -> {
            try {
                new Api(base, key).post("/api/app/sign-out", new org.json.JSONObject());
            } catch (Exception ignored) {
                // Offline: the key is already gone from the phone, which is what matters.
            }
            call.resolve(info());
        }).start();
    }

    @PluginMethod
    public void unlink(PluginCall call) {
        new Store(ctx()).unlink();
        call.resolve(info());
    }

    /** Ask for the phone and call-log permissions, and to read recordings. */
    @PluginMethod
    public void requestPermissions(PluginCall call) {
        String[] aliases = Build.VERSION.SDK_INT >= 33
            ? new String[] { "phone", "audio", "notify" }
            : new String[] { "phone", "storage" };
        requestPermissionForAliases(aliases, call, "afterPermissions");
    }

    @PermissionCallback
    private void afterPermissions(PluginCall call) {
        if (getPermissionState("phone") == PermissionState.GRANTED) {
            SyncWorker.schedule(ctx());
            SyncWorker.soon(ctx(), "drm-sync-permissions", 1);
        }
        call.resolve(info());
    }

    /**
     * Ring a number from this phone's SIM: { phone, leadId? }. Straight to the
     * call when allowed; otherwise the dialer opens with the number typed in.
     */
    @PluginMethod
    public void call(PluginCall call) {
        String phone = CallSync.phone10(call.getString("phone"));
        if (phone.length() != 10) {
            call.reject("Not a 10-digit number");
            return;
        }
        new Store(ctx()).addAppCall(phone, call.getString("leadId"));
        boolean direct = getPermissionState("phone") == PermissionState.GRANTED;
        Intent i = new Intent(direct ? Intent.ACTION_CALL : Intent.ACTION_DIAL, Uri.parse("tel:+91" + phone));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(i);
        } catch (SecurityException | ActivityNotFoundException e) {
            Intent dial = new Intent(Intent.ACTION_DIAL, Uri.parse("tel:+91" + phone));
            dial.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(dial);
            direct = false;
        }
        JSObject r = new JSObject();
        r.put("placed", true);
        r.put("direct", direct);
        call.resolve(r);
    }

    /**
     * Open WhatsApp on the donor's own chat with the receipt PDF attached and the message as its
     * caption, for the devotee to press Send (added in app 1.0.6):
     * { phone, text, fileName, base64 }. Tries WhatsApp, then WhatsApp Business; with neither,
     * the phone's share sheet. Nothing is sent without the devotee pressing Send.
     */
    @PluginMethod
    public void shareToWhatsApp(PluginCall call) {
        String phone = CallSync.phone10(call.getString("phone"));
        String base64 = call.getString("base64");
        String name = call.getString("fileName", "receipt.pdf").replaceAll("[^A-Za-z0-9._-]", "-");
        if (phone.length() != 10 || base64 == null || base64.isEmpty()) {
            call.reject("A 10-digit number and the receipt are needed.");
            return;
        }
        try {
            java.io.File dir = new java.io.File(getContext().getCacheDir(), "receipts");
            if (!dir.exists() && !dir.mkdirs()) throw new java.io.IOException("No room for the receipt.");
            java.io.File file = new java.io.File(dir, name);
            try (java.io.FileOutputStream out = new java.io.FileOutputStream(file)) {
                out.write(android.util.Base64.decode(base64, android.util.Base64.DEFAULT));
            }
            Uri uri = androidx.core.content.FileProvider.getUriForFile(
                getContext(), getContext().getPackageName() + ".fileprovider", file);
            String text = call.getString("text", "");
            for (String pkg : new String[] { "com.whatsapp", "com.whatsapp.w4b" }) {
                Intent i = new Intent(Intent.ACTION_SEND);
                i.setType("application/pdf");
                i.setPackage(pkg);
                i.putExtra(Intent.EXTRA_STREAM, uri);
                i.putExtra(Intent.EXTRA_TEXT, text);
                // WhatsApp opens this contact's chat directly instead of asking who to send to.
                i.putExtra("jid", "91" + phone + "@s.whatsapp.net");
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    getContext().startActivity(i);
                    JSObject r = new JSObject();
                    r.put("opened", pkg);
                    call.resolve(r);
                    return;
                } catch (ActivityNotFoundException ignored) {
                    // Not installed: try the next one.
                }
            }
            Intent share = new Intent(Intent.ACTION_SEND);
            share.setType("application/pdf");
            share.putExtra(Intent.EXTRA_STREAM, uri);
            share.putExtra(Intent.EXTRA_TEXT, text);
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(share, "Send receipt");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            JSObject r = new JSObject();
            r.put("opened", "chooser");
            call.resolve(r);
        } catch (Exception e) {
            call.reject("Could not open WhatsApp: " + e.getMessage());
        }
    }

    /** Report calls and send recordings now. Resolves when done, with any error. */
    @PluginMethod
    public void syncNow(PluginCall call) {
        new Thread(() -> {
            String error = CallSync.run(ctx());
            JSObject r = info();
            r.put("error", error);
            call.resolve(r);
        }).start();
    }

    /** The newest call recording of the last week: can the app see this phone's recordings at all? */
    @PluginMethod
    public void findRecording(PluginCall call) {
        new Thread(() -> {
            RecordingFinder.Found f = RecordingFinder.latest(ctx());
            JSObject r = new JSObject();
            r.put("found", f != null);
            if (f != null) {
                r.put("name", f.name);
                r.put("folder", f.folder);
                r.put("modifiedAt", f.modifiedMs);
                r.put("size", f.size);
                if (f.folder != null && !f.folder.isEmpty()) new Store(ctx()).setLastFolder(f.folder);
            }
            call.resolve(r);
        }).start();
    }

    /** "All files" access: for phones whose recordings are not in the media index. */
    @PluginMethod
    public void openAllFilesSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            open(new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:" + getContext().getPackageName())),
                new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
        }
        call.resolve();
    }

    /** Let the app run in the background, so call-backs are saved even when DRM is closed. */
    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        open(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName())),
            new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        call.resolve();
    }

    /** The app's own notification settings page, so a devotee can switch notifications on in one tap. */
    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        open(i, new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName())));
        call.resolve();
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName())), null);
        call.resolve();
    }

    /**
     * Keep the screen on while the Laptop dialer screen is open (added in app
     * 1.0.4). A locked phone cannot hear the laptop, so the screen must not
     * sleep while the caller is working from the laptop.
     */
    @PluginMethod
    public void keepScreenOn(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", true));
        if (getActivity() == null) {
            call.resolve();
            return;
        }
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            call.resolve();
        });
    }

    /* ---------------------------------------------------------- automatic visits (app 1.1.0) */

    private JSObject trackInfo() {
        Context ctx = ctx();
        JSObject o = new JSObject();
        o.put("fine", VisitTracker.fineGranted(ctx));
        o.put("background", VisitTracker.backgroundGranted(ctx));
        o.put("active", new Store(ctx).fenceActive());
        boolean play;
        try {
            play = com.google.android.gms.common.GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(ctx)
                == com.google.android.gms.common.ConnectionResult.SUCCESS;
        } catch (Exception e) {
            play = false;
        }
        o.put("playServices", play);
        return o;
    }

    /** Is the temple being watched, and what is still to allow? */
    @PluginMethod
    public void visitTrackingInfo(PluginCall call) {
        call.resolve(trackInfo());
    }

    /** Ask for location, then location "all the time" (Android asks for the second one separately). */
    @PluginMethod
    public void requestLocationAccess(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "afterLocationAccess");
        } else {
            afterLocationAccess(call);
        }
    }

    @PermissionCallback
    private void afterLocationAccess(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.resolve(trackInfo());
        } else if (Build.VERSION.SDK_INT >= 29 && !VisitTracker.backgroundGranted(ctx())) {
            requestPermissionForAlias("background", call, "afterBackgroundAccess");
        } else {
            call.resolve(trackInfo());
        }
    }

    @PermissionCallback
    private void afterBackgroundAccess(PluginCall call) {
        call.resolve(trackInfo());
    }

    /** Watch the temple's circle: { lat, lng, radius }. Leaving starts a visit, coming back ends it. */
    @PluginMethod
    public void startVisitTracking(PluginCall call) {
        Double lat = call.getDouble("lat");
        Double lng = call.getDouble("lng");
        Double radius = call.getDouble("radius", 150.0);
        if (lat == null || lng == null) {
            call.reject("The temple's location is needed.");
            return;
        }
        VisitTracker.start(ctx(), lat, lng, radius.floatValue(), new VisitTracker.Done() {
            @Override public void ok() { call.resolve(trackInfo()); }
            @Override public void failed(String why) { call.reject(why); }
        });
    }

    @PluginMethod
    public void stopVisitTracking(PluginCall call) {
        VisitTracker.stop(ctx());
        call.resolve(trackInfo());
    }

    private void open(Intent first, Intent fallback) {
        first.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(first);
        } catch (Exception e) {
            if (fallback != null) {
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    getContext().startActivity(fallback);
                } catch (Exception ignored) { }
            }
        }
    }
}

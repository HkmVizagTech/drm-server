package org.harekrishnavizag.drm;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.content.ContextCompat;

import com.google.android.gms.location.Geofence;
import com.google.android.gms.location.GeofencingClient;
import com.google.android.gms.location.GeofencingRequest;
import com.google.android.gms.location.LocationServices;

/**
 * Automatic visits: watches a circle around the temple with the phone's own place detection.
 *
 * Leaving the circle starts a visit and coming back ends it (GeofenceReceiver -> VisitWorker ->
 * DRM). This is Android's geofencing, not a running GPS: the phone checks the circle with the cell
 * and Wi-Fi signals it already uses, so the battery is barely touched. It needs location "all the
 * time", because the app is usually closed when the devotee walks out of the gate.
 */
final class VisitTracker {
    static final String ACTION = "org.harekrishnavizag.drm.TEMPLE_GEOFENCE";
    private static final String ID = "temple";
    /** Android advises at least 100 m: a smaller circle misses crossings. */
    private static final float MIN_RADIUS_M = 100f;

    private VisitTracker() { }

    static boolean fineGranted(Context ctx) {
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    /** Location all the time. Before Android 10 there is no separate permission. */
    static boolean backgroundGranted(Context ctx) {
        return Build.VERSION.SDK_INT < 29
            || ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasAccess(Context ctx) {
        return fineGranted(ctx) && backgroundGranted(ctx);
    }

    interface Done {
        void ok();
        void failed(String why);
    }

    private static PendingIntent pending(Context ctx) {
        Intent i = new Intent(ctx, GeofenceReceiver.class).setAction(ACTION);
        // Mutable on Android 12+: Play services adds the transition to this intent.
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
        return PendingIntent.getBroadcast(ctx.getApplicationContext(), 0, i, flags);
    }

    /** Watch this circle, replacing any earlier one. Safe to call on every start. */
    @SuppressLint("MissingPermission")
    static void start(Context ctx, double lat, double lng, float radiusM, Done done) {
        Context app = ctx.getApplicationContext();
        if (!hasAccess(app)) {
            done.failed("Allow location all the time for DRM.");
            return;
        }
        float radius = Math.max(MIN_RADIUS_M, radiusM);
        new Store(app).saveFence(lat, lng, radius);
        try {
            GeofencingClient client = LocationServices.getGeofencingClient(app);
            Geofence g = new Geofence.Builder()
                .setRequestId(ID)
                .setCircularRegion(lat, lng, radius)
                .setExpirationDuration(Geofence.NEVER_EXPIRE)
                .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER | Geofence.GEOFENCE_TRANSITION_EXIT)
                .build();
            // Inside the circle when it is set up counts as having arrived (nothing to record);
            // outside does not start a visit - only a real crossing does.
            GeofencingRequest req = new GeofencingRequest.Builder()
                .setInitialTrigger(GeofencingRequest.INITIAL_TRIGGER_ENTER)
                .addGeofence(g)
                .build();
            PendingIntent pi = pending(app);
            client.removeGeofences(pi).addOnCompleteListener(t ->
                client.addGeofences(req, pi)
                    .addOnSuccessListener(v -> { LocationPingWorker.schedule(app); done.ok(); })
                    .addOnFailureListener(e -> done.failed("The phone could not watch the temple: " + e.getMessage())));
        } catch (Exception e) {
            done.failed("The phone could not watch the temple: " + e.getMessage());
        }
    }

    static void stop(Context ctx) {
        Context app = ctx.getApplicationContext();
        new Store(app).clearFence();
        LocationPingWorker.cancel(app);
        try {
            LocationServices.getGeofencingClient(app).removeGeofences(pending(app));
        } catch (Exception ignored) {
            // Nothing was being watched.
        }
    }

    /** After a restart or an app update the phone forgets its circles: put the last one back. */
    static void restore(Context ctx) {
        Store s = new Store(ctx);
        if (!s.fenceActive() || !s.isLinked() || !hasAccess(ctx)) return;
        start(ctx, s.fenceLat(), s.fenceLng(), s.fenceRadius(), new Done() {
            @Override public void ok() { }
            @Override public void failed(String why) { }
        });
    }
}

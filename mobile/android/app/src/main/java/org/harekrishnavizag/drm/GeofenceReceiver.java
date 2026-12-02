package org.harekrishnavizag.drm;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.location.Location;

import com.google.android.gms.location.Geofence;
import com.google.android.gms.location.GeofencingEvent;

/** Hears the phone cross the temple's circle and hands it to VisitWorker, which tells DRM. */
public class GeofenceReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        GeofencingEvent ev = GeofencingEvent.fromIntent(intent);
        if (ev == null || ev.hasError()) return;
        int t = ev.getGeofenceTransition();
        String event = t == Geofence.GEOFENCE_TRANSITION_EXIT ? "exit" : t == Geofence.GEOFENCE_TRANSITION_ENTER ? "enter" : null;
        if (event == null) return;
        Store s = new Store(ctx);
        if (!s.isLinked() || !s.fenceActive()) return;
        Location l = ev.getTriggeringLocation();
        // No fix with the event: the temple itself is the best guess, marked as rough by its accuracy.
        double lat = l != null ? l.getLatitude() : s.fenceLat();
        double lng = l != null ? l.getLongitude() : s.fenceLng();
        float acc = l != null && l.hasAccuracy() ? l.getAccuracy() : s.fenceRadius();
        VisitWorker.enqueue(ctx, event, lat, lng, acc, System.currentTimeMillis());
    }
}

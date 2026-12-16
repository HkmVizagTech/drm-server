package org.harekrishnavizag.drm;

import android.annotation.SuppressLint;
import android.content.Context;
import android.location.Location;

import androidx.annotation.NonNull;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import com.google.android.gms.location.CurrentLocationRequest;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import com.google.android.gms.tasks.Tasks;

import org.json.JSONObject;

import java.util.concurrent.TimeUnit;

/**
 * Tells DRM where the phone is, every 15 minutes (the shortest Android allows for background work), so the
 * devotee team can see where each devotee is. Runs only while the phone is linked and the temple's circle is being
 * watched - that is, while the devotee has allowed location all the time. DRM keeps only the latest point.
 */
public class LocationPingWorker extends Worker {
    private static final String NAME = "drm-location-ping";

    public LocationPingWorker(@NonNull Context ctx, @NonNull WorkerParameters params) {
        super(ctx, params);
    }

    static void schedule(Context ctx) {
        PeriodicWorkRequest w = new PeriodicWorkRequest.Builder(LocationPingWorker.class, 15, TimeUnit.MINUTES)
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build();
        WorkManager.getInstance(ctx.getApplicationContext()).enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, w);
    }

    static void cancel(Context ctx) {
        WorkManager.getInstance(ctx.getApplicationContext()).cancelUniqueWork(NAME);
    }

    @SuppressLint("MissingPermission")
    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        Store s = new Store(ctx);
        if (!s.isLinked() || !s.fenceActive() || !VisitTracker.hasAccess(ctx)) return Result.success();
        try {
            FusedLocationProviderClient client = LocationServices.getFusedLocationProviderClient(ctx);
            CurrentLocationRequest req = new CurrentLocationRequest.Builder()
                .setPriority(Priority.PRIORITY_BALANCED_POWER_ACCURACY)
                .setMaxUpdateAgeMillis(2 * 60 * 1000)
                .setDurationMillis(30 * 1000)
                .build();
            Location l = Tasks.await(client.getCurrentLocation(req, null), 40, TimeUnit.SECONDS);
            if (l == null) l = Tasks.await(client.getLastLocation(), 10, TimeUnit.SECONDS);
            if (l == null) return Result.success();
            JSONObject body = new JSONObject();
            body.put("lat", l.getLatitude());
            body.put("lng", l.getLongitude());
            if (l.hasAccuracy()) body.put("accuracy", l.getAccuracy());
            body.put("at", l.getTime() > 0 ? l.getTime() : System.currentTimeMillis());
            new Api(s.baseUrl(), s.deviceKey()).post("/api/app/location", body);
            return Result.success();
        } catch (Api.HttpError e) {
            return e.code >= 500 || e.code == 408 || e.code == 429 ? Result.retry() : Result.success();
        } catch (Exception e) {
            return Result.success();
        }
    }
}

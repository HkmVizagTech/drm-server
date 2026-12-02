package org.harekrishnavizag.drm;

import android.content.Context;

import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONObject;

import java.util.concurrent.TimeUnit;

/**
 * Tells DRM that the phone left or came back to the temple. Kept until it is sent: with no signal
 * the work waits for the network and tries again, and the event carries the time it really
 * happened, so a late report still lands at the right moment.
 */
public class VisitWorker extends Worker {
    /** Give up after this many tries: by then the visit is long over and DRM would ignore it. */
    private static final int MAX_ATTEMPTS = 30;

    public VisitWorker(@NonNull Context ctx, @NonNull WorkerParameters params) {
        super(ctx, params);
    }

    static void enqueue(Context ctx, String event, double lat, double lng, float accuracy, long at) {
        Data data = new Data.Builder()
            .putString("event", event)
            .putDouble("lat", lat)
            .putDouble("lng", lng)
            .putFloat("accuracy", accuracy)
            .putLong("at", at)
            .build();
        OneTimeWorkRequest w = new OneTimeWorkRequest.Builder(VisitWorker.class)
            .setInputData(data)
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(ctx.getApplicationContext()).enqueue(w);
    }

    @NonNull
    @Override
    public Result doWork() {
        Store s = new Store(getApplicationContext());
        if (!s.isLinked()) return Result.success();
        try {
            JSONObject body = new JSONObject();
            body.put("event", getInputData().getString("event"));
            body.put("lat", getInputData().getDouble("lat", 0));
            body.put("lng", getInputData().getDouble("lng", 0));
            body.put("accuracy", getInputData().getFloat("accuracy", 0));
            body.put("at", getInputData().getLong("at", System.currentTimeMillis()));
            new Api(s.baseUrl(), s.deviceKey()).post("/api/app/visits/auto", body);
            return Result.success();
        } catch (Api.HttpError e) {
            // DRM answered and said no (signed out, not a devotee, bad data): trying again will not help.
            if (e.code >= 500 || e.code == 408 || e.code == 429) return retry();
            return Result.success();
        } catch (Exception e) {
            return retry();
        }
    }

    private Result retry() {
        return getRunAttemptCount() >= MAX_ATTEMPTS ? Result.success() : Result.retry();
    }
}

package com.marutham.agrolink;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Sends the agent's position while a parcel is on the road, also when the app is hidden
 * behind Google Maps or the phone is locked (AGT-08). A notification is shown the whole
 * time. It ends when the web app says so, when the server answers that no parcel is being
 * carried, when the login is no longer valid, when the app is swiped away, or after 12 hours.
 */
public class DeliveryLocationService extends Service implements LocationListener {

    private static final String TAG = "DeliveryLocation";
    private static final String CHANNEL = "delivery_location";
    private static final int NOTIFICATION_ID = 4108;
    private static final long EVERY_MS = 30_000;
    private static final long MAX_MS = 12 * 60 * 60 * 1000L;

    private final Handler main = new Handler(Looper.getMainLooper());
    private ExecutorService network;
    private LocationManager locations;
    private Location latest;
    private volatile String url;
    private volatile String token;
    private long startedAt;
    private boolean listening;
    private volatile boolean sending;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            if (System.currentTimeMillis() - startedAt > MAX_MS) {
                stopSelf();
                return;
            }
            send();
            main.postDelayed(this, EVERY_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        network = Executors.newSingleThreadExecutor();
        locations = (LocationManager) getSystemService(LOCATION_SERVICE);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        url = intent.getStringExtra("url");
        token = intent.getStringExtra("token");
        startedAt = System.currentTimeMillis();
        try {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification(intent.getStringExtra("title"), intent.getStringExtra("text")),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            );
            if (!listening) listen();
        } catch (RuntimeException e) {
            // Permission taken back, or started while hidden. The app still works without it.
            Log.w(TAG, "could not start", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        main.removeCallbacks(tick);
        main.post(tick);
        return START_NOT_STICKY;
    }

    @SuppressLint("MissingPermission") // checked by the plugin; a SecurityException is caught above
    private void listen() {
        for (String provider : new String[] { LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER }) {
            if (!locations.getAllProviders().contains(provider)) continue;
            try {
                locations.requestLocationUpdates(provider, EVERY_MS, 0, this, Looper.getMainLooper());
                listening = true;
            } catch (SecurityException e) {
                // Approximate location only: GPS is refused, the network one still works.
                Log.w(TAG, provider + " refused", e);
            }
        }
        if (!listening) throw new IllegalStateException("no location provider");
    }

    private Notification notification(String title, String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_LOW));
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_location)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
            .setOngoing(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }

    @Override
    public void onLocationChanged(Location l) {
        // A rough network fix must not replace a good GPS one from the same half minute.
        boolean worse =
            latest != null && l.getTime() - latest.getTime() < EVERY_MS && l.getAccuracy() > latest.getAccuracy();
        if (!worse) latest = l;
    }

    /** Send the newest position once. With nothing new, only ask whether to go on. */
    private void send() {
        if (sending) return;
        sending = true;
        final Location l = latest;
        latest = null;
        network.execute(() -> {
            boolean keep = true;
            try {
                keep = post(l);
            } catch (Exception e) {
                Log.w(TAG, "not sent: " + e.getMessage()); // no signal: the next one tries again
            } finally {
                sending = false;
            }
            if (!keep) main.post(this::stopSelf);
        });
    }

    private boolean post(Location l) throws Exception {
        JSONObject body = new JSONObject();
        if (l != null) body.put("lat", l.getLatitude()).put("lng", l.getLongitude());
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setRequestMethod("POST");
            c.setConnectTimeout(15_000);
            c.setReadTimeout(15_000);
            c.setInstanceFollowRedirects(false); // never carry the login to another address
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setDoOutput(true);
            try (OutputStream out = c.getOutputStream()) {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = c.getResponseCode();
            if (status == 401 || status == 403) return false;
            if (status != 200) return true;
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[1024];
                for (int n; (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
                return new JSONObject(buf.toString("UTF-8")).optBoolean("keep", true);
            }
        } finally {
            c.disconnect();
        }
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        main.removeCallbacksAndMessages(null);
        locations.removeUpdates(this);
        network.shutdownNow();
        super.onDestroy();
    }

    // Older Android calls these; without bodies it would crash when GPS is switched off.
    @Override
    public void onProviderEnabled(String provider) {}

    @Override
    public void onProviderDisabled(String provider) {}

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}

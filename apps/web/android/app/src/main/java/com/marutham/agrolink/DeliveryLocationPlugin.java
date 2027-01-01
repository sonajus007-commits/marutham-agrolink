package com.marutham.agrolink;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Starts and stops {@link DeliveryLocationService} from the web app. */
@CapacitorPlugin(name = "DeliveryLocation")
public class DeliveryLocationPlugin extends Plugin {

    /** Must be called with the app on screen: Android refuses a location service otherwise. */
    @PluginMethod
    public void start(PluginCall call) {
        String url = call.getString("url");
        String token = call.getString("token");
        if (url == null || token == null) {
            call.reject("url and token are required");
            return;
        }
        Context ctx = getContext();
        if (!granted(ctx, Manifest.permission.ACCESS_FINE_LOCATION) && !granted(ctx, Manifest.permission.ACCESS_COARSE_LOCATION)) {
            call.reject("Location permission is not granted", "DENIED");
            return;
        }
        Intent i = new Intent(ctx, DeliveryLocationService.class)
            .putExtra("url", url)
            .putExtra("token", token)
            .putExtra("title", call.getString("title", ""))
            .putExtra("text", call.getString("text", ""));
        try {
            ContextCompat.startForegroundService(ctx, i);
            call.resolve(new JSObject());
        } catch (RuntimeException e) {
            call.reject("Could not start location sharing", e);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), DeliveryLocationService.class));
        call.resolve();
    }

    private static boolean granted(Context ctx, String permission) {
        return ContextCompat.checkSelfPermission(ctx, permission) == PackageManager.PERMISSION_GRANTED;
    }
}

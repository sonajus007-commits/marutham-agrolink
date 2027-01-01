package com.marutham.agrolink;

import android.content.pm.ApplicationInfo;
import android.os.Build;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private static final String LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(DeliveryLocationPlugin.class); // before super: that starts the bridge
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        // Test builds talk to a laptop on the same Wi-Fi, which Android 17 blocks until
        // the user allows it. The permission is declared only in src/debug, so a store
        // build never asks.
        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (debuggable && Build.VERSION.SDK_INT >= 37) {
            requestPermissions(new String[] { LOCAL_NETWORK }, 0);
        }
    }
}

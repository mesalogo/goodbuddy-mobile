package org.goodbuddy.test.sharefixture;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

/** Test-only sender. Run only on a disposable emulator; no user files or network. */
public final class SendActivity extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        String mode = getIntent().getStringExtra("mode");
        if (mode == null) mode = "image";
        if (!mode.equals("image") && !mode.equals("large") && !mode.equals("declared-large")) {
            finish(); return;
        }
        Uri uri = Uri.parse("content://org.goodbuddy.test.sharefixture.files/" + mode);
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setPackage("com.anonymous.goodbuddymobileprobe");
        send.setType(mode.equals("large") || mode.equals("declared-large") ? "application/octet-stream" : "image/png");
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.setClipData(ClipData.newRawUri("Synthetic fixture", uri));
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivity(send);
        finish();
    }
}

package org.goodbuddy.test.sharefixture;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.RandomAccessFile;

/** Supplies a tiny PNG and an oversized stream with either known or unknown size. */
public final class FixtureProvider extends ContentProvider {
    private static final byte[] PNG = Base64.decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", Base64.DEFAULT);
    private static final int LARGE = 8 * 1024 * 1024 + 1;

    @Override public boolean onCreate() { return true; }
    private boolean large(Uri uri) { return "large".equals(uri.getLastPathSegment()) || "declared-large".equals(uri.getLastPathSegment()); }
    @Override public String getType(Uri uri) { return large(uri) ? "application/octet-stream" : "image/png"; }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        String[] fields = projection == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
        MatrixCursor cursor = new MatrixCursor(fields);
        Object[] values = new Object[fields.length];
        for (int i = 0; i < fields.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(fields[i])) values[i] = large(uri) ? "ShareOversizeFixture.bin" : "ShareImageFixture.png";
            if (OpenableColumns.SIZE.equals(fields[i])) values[i] = "large".equals(uri.getLastPathSegment()) ? null : large(uri) ? LARGE : PNG.length;
        }
        cursor.addRow(values);
        return cursor;
    }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException("Read only");
        Log.i("GBShareFixture", "OPEN " + uri.getLastPathSegment());
        try {
            File file = new File(getContext().getCacheDir(), large(uri) ? "large.bin" : "image.png");
            if (large(uri)) {
                try (RandomAccessFile out = new RandomAccessFile(file, "rw")) { out.setLength(LARGE); }
            } else {
                try (FileOutputStream out = new FileOutputStream(file)) { out.write(PNG); }
            }
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
        } catch (Exception e) { throw new FileNotFoundException("Fixture unavailable"); }
    }
    @Override public Uri insert(Uri u, ContentValues v) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri u, String s, String[] a) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { throw new UnsupportedOperationException(); }
}

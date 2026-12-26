package com.brangkas.pribadi;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.PowerManager;

/** Menjaga aplikasi tetap hidup selama upload berjalan. */
public class UploadService extends Service {
    static final String STOP = "stop";
    private static final String CHANNEL = "upload";
    private static final int ID = 1, DONE_ID = 2;
    private PowerManager.WakeLock wakeLock;

    private static Notification build(Context c, String text, int done, int total, boolean ongoing) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Upload", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(c, 0,
                new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = new Notification.Builder(c, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle("Brangkas")
                .setContentText(text)
                .setContentIntent(open)
                .setOnlyAlertOnce(true)
                .setOngoing(ongoing);
        if (ongoing) b.setProgress(total, done, total == 0);
        return b.build();
    }

    static void update(Context c, int done, int total) {
        c.getSystemService(NotificationManager.class)
                .notify(ID, build(c, "Mengunggah " + done + " dari " + total, done, total, true));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            getSystemService(NotificationManager.class)
                    .notify(DONE_ID, build(this, intent.getStringExtra("result"), 0, 0, false));
            stopSelf();
            return START_NOT_STICKY;
        }
        startForeground(ID, build(this, "Mengunggah…", 0, 0, true), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        if (wakeLock == null) {
            wakeLock = getSystemService(PowerManager.class)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "brangkas:upload");
            wakeLock.acquire(3 * 60 * 60 * 1000L);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}

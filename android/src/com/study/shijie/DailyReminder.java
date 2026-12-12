package com.study.shijie;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import java.time.LocalDate;
import java.time.ZonedDateTime;

/** A single inexact, local-time alarm. No study records, web credentials or network access. */
public final class DailyReminder extends BroadcastReceiver {
    static final String OPEN = "com.study.shijie.REVIEW";
    static final String CHANNEL = "study.daily.review";
    private static final String TRIGGER = "com.study.shijie.DAILY_REMINDER";
    private static final int ID = 103;
    private static final int OFF = -1;

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("daily-reminder", Context.MODE_PRIVATE);
    }

    static void ensureChannel(Context c) {
        NotificationManager manager = c.getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(CHANNEL, "每日复习", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("在自己选择的时间提醒复习。");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    static boolean permitted(Context c) {
        if (Build.VERSION.SDK_INT >= 33 &&
            c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            return false;
        NotificationManager manager = c.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
        return manager.areNotificationsEnabled() && channel != null &&
            channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    static int current(Context c) {
        int value = prefs(c).getInt("minute", OFF);
        return value >= 0 && value < 1440 && permitted(c) ? value : OFF;
    }

    private static PendingIntent alarm(Context c, int flags) {
        Intent intent = new Intent(c, DailyReminder.class).setAction(TRIGGER);
        return PendingIntent.getBroadcast(c, ID, intent, flags | PendingIntent.FLAG_IMMUTABLE);
    }

    static void disable(Context c) {
        prefs(c).edit().clear().apply();
        PendingIntent old = alarm(c, PendingIntent.FLAG_NO_CREATE);
        if (old != null) {
            c.getSystemService(AlarmManager.class).cancel(old);
            old.cancel();
        }
        c.getSystemService(NotificationManager.class).cancel(ID);
    }

    // Compute tomorrow in the current time zone. A fixed 24 h interval drifts on DST changes.
    static ZonedDateTime next(ZonedDateTime now, int minute, String sentDate) {
        LocalDate day = now.toLocalDate();
        ZonedDateTime due = day.atTime(minute / 60, minute % 60).atZone(now.getZone());
        if (!due.isAfter(now) || day.toString().equals(sentDate))
            due = day.plusDays(1).atTime(minute / 60, minute % 60).atZone(now.getZone());
        return due;
    }

    static boolean set(Context c, int minute) {
        if (minute < 0 || minute > 1439 || !permitted(c)) return false;
        SharedPreferences p = prefs(c);
        ZonedDateTime now = ZonedDateTime.now();
        String sentDate = p.getInt("minute", OFF) == minute ? p.getString("sent", "") : "";
        ZonedDateTime due = next(now, minute, sentDate);
        long target = due.toInstant().toEpochMilli();
        try {
            c.getSystemService(AlarmManager.class).setWindow(
                AlarmManager.RTC_WAKEUP, target, 15 * 60_000L, alarm(c, PendingIntent.FLAG_UPDATE_CURRENT));
        } catch (RuntimeException unsupported) {
            disable(c);
            return false;
        }
        p.edit().putInt("minute", minute).putString("sent", sentDate)
            .putString("zone", now.getZone().getId()).putLong("target", target)
            .putString("dueDate", due.toLocalDate().toString()).apply();
        return true;
    }

    static void restore(Context c, boolean force) {
        SharedPreferences p = prefs(c);
        int minute = p.getInt("minute", OFF);
        if (minute < 0) return;
        if (!permitted(c)) { disable(c); return; }
        if (force || alarm(c, PendingIntent.FLAG_NO_CREATE) == null ||
            !ZonedDateTime.now().getZone().getId().equals(p.getString("zone", "")) ||
            System.currentTimeMillis() > p.getLong("target", 0) + 6 * 3600_000L)
            set(c, minute);
    }

    @Override public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action) || Intent.ACTION_TIME_CHANGED.equals(action) ||
            Intent.ACTION_TIMEZONE_CHANGED.equals(action) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            restore(context, true);
            return;
        }
        if (!TRIGGER.equals(action)) return;
        int minute = current(context);
        if (minute == OFF) { disable(context); return; }
        SharedPreferences p = prefs(context);
        long delay = System.currentTimeMillis() - p.getLong("target", 0);
        String due = p.getString("dueDate", "");
        // Ignore a cancelled alarm racing with a time change or an excessively delayed delivery.
        if (delay >= 0 && delay < 6 * 3600_000L && !due.equals(p.getString("sent", ""))) {
            Intent open = new Intent(context, MainActivity.class).setAction(OPEN)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent tap = PendingIntent.getActivity(context, ID, open,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification reminder = new Notification.Builder(context, CHANNEL)
                    .setSmallIcon(R.drawable.ic_review)
                    .setContentTitle("每日复习")
                    .setContentText("先试着回忆，再打开卡片核对。")
                    .setContentIntent(tap)
                    .setCategory(Notification.CATEGORY_REMINDER)
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setAutoCancel(true).setOnlyAlertOnce(true)
                    .setTimeoutAfter(6 * 3600_000L).build();
            try {
                context.getSystemService(NotificationManager.class).notify(ID, reminder);
                p.edit().putString("sent", due).apply();
            } catch (SecurityException denied) {
                disable(context);
                return;
            }
        }
        set(context, minute);
    }
}

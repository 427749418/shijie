package com.study.shijie;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import java.io.File;
import java.util.Locale;
import java.util.Set;

/** Foreground-only English practice. Audio bytes and file paths never cross into WebView. */
final class PracticeAudio {
    interface Listener { void onState(String state, boolean hasRecording, String message); }

    private static final int LIMIT = 45_000;
    private static final String NO_VOICE = "未找到可用的离线英语语音，请在系统语音设置中安装英语语音包。";
    private final Activity owner;
    private final Listener listener;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final File take, draft;
    private TextToSpeech tts;
    private MediaRecorder recorder;
    private MediaPlayer player;
    private String state = "idle", message = "";
    private boolean released;
    private int generation;
    private final Runnable limitReached = () -> finish(true);
    private final Runnable ttsTimeout = () -> {
        if (tts != null && "speaking".equals(state)) error("系统语音服务没有响应，请检查离线英语语音设置。");
    };

    PracticeAudio(Activity owner, Listener listener) {
        this.owner = owner;
        this.listener = listener;
        File dir = owner.getCacheDir();
        take = new File(dir, "shijie-practice.m4a");
        draft = new File(dir, "shijie-practice-part.m4a");
        if (draft.isFile()) draft.delete();
    }

    private boolean hasRecording() { return take.isFile() && take.length() > 0; }
    void publish() { if (!released) listener.onState(state, hasRecording(), message); }
    private void update(String status, String text) {
        state = status;
        message = text;
        publish();
    }
    void error(String text) {
        stopOutput();
        update("error",text);
    }
    boolean recording() { return recorder != null; }

    void perform(AudioRequest r) {
        if (released) return;
        if (recording() && !"finish".equals(r.action) && !"stop".equals(r.action) && !"clear".equals(r.action)) {
            update("recording","正在录音，请先结束本次录音。");
            return;
        }
        switch (r.action) {
            case "stop":
            case "finish": stop(); break;
            case "record": record(); break;
            case "play": play(); break;
            case "speak": speak(r); break;
            case "clear":
                stopOutput();
                discardInput();
                if ((take.exists() && !take.delete()) || (draft.exists() && !draft.delete()))
                    update("error","未能清除本机录音，请稍后重试。");
                else update("idle","已删除本机录音。");
                break;
            case "settings":
                stop();
                openTtsSettings();
                break;
        }
    }

    private void openTtsSettings() {
        try {
            owner.startActivity(new Intent("com.android.settings.TTS_SETTINGS").setPackage("com.android.settings"));
        } catch (RuntimeException e) {
            try {
                owner.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            } catch (RuntimeException unavailable) {
                error("请在系统设置中搜索“文字转语音”，安装离线英语语音包。");
            }
        }
    }

    private static boolean offlineEnglish(Voice voice) {
        if (voice == null || voice.isNetworkConnectionRequired() || voice.getLocale()==null ||
                !"en".equalsIgnoreCase(voice.getLocale().getLanguage())) return false;
        Set<String> features = voice.getFeatures();
        return features != null && !features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED);
    }

    private static int preference(Voice voice) {
        String region = voice.getLocale().getCountry();
        return ("US".equals(region) ? 2000 : "GB".equals(region) ? 1000 : 0) + voice.getQuality();
    }

    private static Voice chooseVoice(TextToSpeech engine) {
        Set<Voice> voices = engine.getVoices();
        Voice chosen = null;
        if (voices != null) for (Voice voice : voices) {
            if (offlineEnglish(voice) && (chosen == null || preference(voice)>preference(chosen))) chosen=voice;
        }
        return chosen;
    }

    private void speak(AudioRequest request) {
        stopOutput();
        if (request.text.length() > TextToSpeech.getMaxSpeechInputLength()) {
            error("这段文字太长，请分句朗读。");
            return;
        }
        final int id = generation;
        update("speaking","正在准备离线朗读…");
        try {
            // Post to the main queue even if platform initialization calls back immediately.
            tts = new TextToSpeech(owner.getApplicationContext(), result ->
                    ui.post(() -> startSpeech(id,request,result)));
            ui.postDelayed(ttsTimeout, 12000);
        } catch (RuntimeException e) { error(NO_VOICE); }
    }

    private void startSpeech(int id, AudioRequest r, int status) {
        if (released || id!=generation || tts==null) return;
        if (status != TextToSpeech.SUCCESS) { error(NO_VOICE); return; }
        try {
            Voice choice = chooseVoice(tts);
            if (choice == null || tts.setVoice(choice) != TextToSpeech.SUCCESS) {
                error(NO_VOICE); return;
            }
            Voice selected = tts.getVoice();
            if (!offlineEnglish(selected) || !choice.getName().equals(selected.getName()) ||
                    tts.setSpeechRate(r.rate)!=TextToSpeech.SUCCESS) {
                error(NO_VOICE); return;
            }
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                public void onStart(String ignored) {
                    ui.post(() -> {
                        if (id!=generation || released) return;
                        ui.removeCallbacks(ttsTimeout);
                        update("speaking","正在离线朗读。");
                    });
                }
                public void onDone(String ignored) { complete(true); }
                public void onError(String ignored) { complete(false); }
                @Override public void onError(String ignored, int code) { complete(false); }
                @Override public void onStop(String ignored, boolean interrupted) { complete(true); }
                private void complete(boolean ok) {
                    ui.post(() -> {
                        if (id!=generation || released) return;
                        if (ok) {stopOutput();update("idle","朗读已结束。");}
                        else error("无法离线朗读，请检查系统英语语音包。");
                    });
                }
            });
            if (tts.speak(r.text,TextToSpeech.QUEUE_FLUSH,null,"shijie-"+id)!=TextToSpeech.SUCCESS)
                error("朗读失败，请检查英语语音设置。");
        } catch (RuntimeException e) { error(NO_VOICE); }
    }

    @SuppressWarnings("deprecation")
    private void record() {
        stopOutput();
        if (owner.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            error("未授权麦克风，无法录音。");return;
        }
        try {
            recorder = Build.VERSION.SDK_INT>=31 ? new MediaRecorder((Context)owner) : new MediaRecorder();
            recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            recorder.setAudioChannels(1);
            recorder.setAudioSamplingRate(44100);
            recorder.setAudioEncodingBitRate(96000);
            recorder.setOutputFile(draft);
            recorder.setMaxDuration(LIMIT);
            recorder.setOnInfoListener((source,what,extra)->{
                if (source==recorder && what==MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) finish(true);
            });
            recorder.setOnErrorListener((source,what,extra)->{
                if (source!=recorder) return;
                discardInput();
                error("录音中断，请检查麦克风或可用存储空间。");
            });
            recorder.prepare();
            recorder.start();
            // Finish slightly before the platform cutoff to avoid asynchronous stop races.
            ui.postDelayed(limitReached,LIMIT-150);
            update("recording","正在录音，最长 45 秒。");
        } catch (Exception e) {
            discardInput();
            error("无法录音，请检查系统麦克风开关、权限或占用情况。");
        }
    }

    private void finish(boolean auto) {
        if (recorder == null) return;
        ui.removeCallbacks(limitReached);
        MediaRecorder source = recorder;
        recorder=null;
        boolean successful=false;
        try {
            source.stop();
            successful=true;
        } catch (IllegalStateException stopped) {
            successful=auto;
        } catch (RuntimeException tooShort) {
            successful=false;
        } finally {
            try { source.release(); } catch (RuntimeException ignored) {}
        }
        if (successful && draft.length()>0 && draft.renameTo(take)) {
            update("idle",auto ? "已达到录音时限，录音保存在本机。" : "录音已保存，可回放。");
        } else {
            draft.delete();
            update("error","录音过短或保存失败，请重试。");
        }
    }

    private void discardInput() {
        ui.removeCallbacks(limitReached);
        MediaRecorder source=recorder;
        recorder=null;
        if (source!=null) {
            try { source.stop(); } catch (RuntimeException ignored) {}
            try { source.release(); } catch (RuntimeException ignored) {}
            draft.delete();
        }
    }

    private void play() {
        stopOutput();
        if (!hasRecording()) {error("还没有录音，请先录一段。");return;}
        try {
            player=new MediaPlayer();
            player.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
            player.setDataSource(take.getAbsolutePath());
            player.setOnPreparedListener(p -> {
                if (p!=player || released) return;
                try {
                    p.start();
                    update("playing","正在回放本机录音。");
                } catch (RuntimeException e) {error("无法开始回放，请重新录制。");}
            });
            player.setOnCompletionListener(p -> {
                if (p!=player) return;
                stopOutput(); update("idle","回放已结束。");
            });
            player.setOnErrorListener((p,what,extra) -> {
                if (p==player) error("这段录音无法播放，请重新录制。");
                return true;
            });
            update("playing","正在打开录音…");
            player.prepareAsync();
        } catch (Exception e) {error("无法打开录音，请重新录制。");}
    }

    private void stopOutput() {
        generation++;
        ui.removeCallbacks(ttsTimeout);
        if (player!=null) {
            MediaPlayer p=player;
            player=null;
            try { p.release(); } catch (RuntimeException ignored) {}
        }
        if (tts!=null) {
            TextToSpeech engine=tts;
            tts=null;
            try { engine.stop(); } catch (RuntimeException ignored) {}
            try { engine.shutdown(); } catch (RuntimeException ignored) {}
        }
    }

    void stop() {
        stopOutput();
        if (recording()) finish(false);
        else update("idle","");
    }

    void release() {
        released=true;
        stop();
        ui.removeCallbacksAndMessages(null);
    }
}

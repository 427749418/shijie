package com.study.shijie;

import android.annotation.SuppressLint;
import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebBackForwardList;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int FULL = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;
    private static final int PAPER = 0xfff6f7f1, NIGHT = 0xff101b17, GREEN = 0xff174d40;
    private static final int IMPORT = 51, EXPORT = 52, REMINDER_PERMISSION = 53, MIC_PERMISSION = 54;
    private static final int MAX_BACKUP = 2 * 1024 * 1024;
    private static final String EXPORT_REQUEST = "shijie://export-progress";
    private static final String DUOLINGO_PACKAGE = "com.duolingo";
    private static final String DUOLINGO_WEB = "https://www.duolingo.com/learn";
    private static final String HOME = Site.ORIGIN + Site.BASE;
    private static final URI ORIGIN = URI.create(Site.ORIGIN);
    private FrameLayout root;
    private ProgressBar loading;
    private WebView web;
    private LinearLayout errorPane;
    private boolean dark, hasApp, exporting;
    private boolean pendingReview;
    private int pendingMinute = -1;
    private PracticeAudio audio;
    private boolean resumed, waitingForMic;
    private String pendingRecordPage, audioPage;
    private int previousPageType = -1;
    private long lastTap;
    private float downX, downY;
    private boolean canPull;
    private ValueCallback<Uri[]> picker;
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }
    private boolean alive() { return !isFinishing() && !isDestroyed(); }
    private void note(String text) {
        if (alive()) Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    // The host also serves unrelated sites. Keep all app and worker requests in this one subtree.
    static boolean allowed(String value) {
        if (value == null || value.indexOf('\\') >= 0) return false;
        try {
            URI u = new URI(value);
            if (!ORIGIN.getScheme().equalsIgnoreCase(u.getScheme()) ||
                !ORIGIN.getRawAuthority().equalsIgnoreCase(u.getRawAuthority()) || u.getRawUserInfo() != null) return false;
            String raw = u.getRawPath();
            if (raw == null || !raw.startsWith(Site.BASE)) return false;
            String lower = raw.toLowerCase(Locale.ROOT);
            if (lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") ||
                lower.contains("%00") || lower.contains("%25")) return false;
            return raw.equals(u.normalize().getRawPath());
        } catch (Exception invalid) { return false; }
    }

    private static WebResourceResponse filter(WebResourceRequest req) {
        if (allowed(req.getUrl().toString())) return null;
        return new WebResourceResponse("text/plain","UTF-8",403,"Blocked",null,new ByteArrayInputStream(new byte[0]));
    }

    private static boolean shell(String url) {
        if (!allowed(url)) return false;
        String path = Uri.parse(url).getPath();
        return Site.BASE.equals(path) || (Site.BASE+"index.html").equals(path);
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        root = new FrameLayout(this);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((v, wi) -> {
                android.graphics.Insets i = wi.getInsets(WindowInsets.Type.systemBars() |
                        WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left,i.top,i.right,i.bottom);
                return WindowInsets.CONSUMED;
            });
        } else root.setFitsSystemWindows(true);
        setContentView(root);
        paint((getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES);

        CookieManager.getInstance().setAcceptCookie(true);
        ServiceWorkerController worker = ServiceWorkerController.getInstance();
        worker.getServiceWorkerWebSettings().setAllowContentAccess(false);
        worker.getServiceWorkerWebSettings().setAllowFileAccess(false);
        worker.setServiceWorkerClient(new ServiceWorkerClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest req) {
                return filter(req);
            }
        });
        audio = new PracticeAudio(this,this::publishAudio);
        createBrowser();
        String restored = state == null ? null : state.getString("route");
        pendingReview = state == null ? isReviewAction(getIntent().getAction()) : state.getBoolean("pendingReview");
        if (state != null) pendingMinute=state.getInt("pendingMinute",-1);
        web.loadUrl(pendingReview ? HOME+REVIEW_ROUTE : shell(restored) ? restored : HOME);
    }

    // The launcher opens the in-app home. Only a review reminder has a specific destination.
    static final String REVIEW_ROUTE = "#/cards";
    static boolean isReviewAction(String action) {
        return DailyReminder.OPEN.equals(action);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!isReviewAction(intent.getAction())) return;
        leavePractice();
        pendingReview=true;
        if (web==null) createBrowser();
        if (errorPane==null && hasApp && shell(web.getUrl())) openReviewIfReady();
        else web.loadUrl(HOME+REVIEW_ROUTE);
    }

    private void openReviewIfReady() {
        if (!pendingReview || !hasApp || web==null || !shell(web.getUrl())) return;
        pendingReview=false;
        web.evaluateJavascript("location.hash="+JSONObject.quote(REVIEW_ROUTE),null);
    }

    private void publishAudio(String state, boolean hasRecording, String message) {
        if (!alive() || !hasApp || web==null || errorPane!=null || !shell(web.getUrl())) return;
        // State only. No words, recording bytes, file locations or app settings are returned.
        web.evaluateJavascript("window.ShijieAudio={state:"+JSONObject.quote(state)+
                ",hasRecording:"+hasRecording+",message:"+JSONObject.quote(message)+"};"+
                "window.dispatchEvent(new CustomEvent('shijie-audio',{detail:window.ShijieAudio}));",null);
    }

    private void leavePractice() {
        pendingRecordPage=null;
        audioPage=null;
        if (audio!=null) audio.stop();
    }

    private void continueRecord() {
        if (waitingForMic || pendingRecordPage==null || !resumed || !hasWindowFocus()) return;
        String page=pendingRecordPage;
        pendingRecordPage=null;
        if (alive() && web!=null && errorPane==null && hasApp && shell(page) && page.equals(web.getUrl()))
            audio.perform(AudioRequest.parse("shijie://audio?action=record"));
    }

    private void audioCommand(WebView source, String page, AudioRequest r) {
        if (!alive() || !resumed || !hasWindowFocus() || !hasApp || source!=web ||
                errorPane!=null || !shell(page) || !page.equals(source.getUrl())) return;
        if (r==null) {
            if (!audio.recording()) audio.error("朗读文字或语速无效，请分句重试。");
            return;
        }
        pendingRecordPage=null;
        if ("record".equals(r.action) && !audio.recording() &&
                checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED) {
            if (waitingForMic) return;
            audio.stop();
            pendingRecordPage=page;
            waitingForMic=true;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO},MIC_PERMISSION);
        } else audio.perform(r);
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) continueRecord();
    }

    private void publishReminder() {
        if (!alive() || web==null || !hasApp || !shell(web.getUrl())) return;
        int minute=DailyReminder.current(this);
        web.evaluateJavascript("window.ShijieReminderMinute="+minute+";"+
                "window.dispatchEvent(new CustomEvent('shijie-reminder',{detail:{minute:"+minute+"}}))",null);
    }

    private void setReminder(int minute) {
        if (minute==-1) {
            pendingMinute=-1;
            DailyReminder.disable(this);
            note("已关闭每日复习提醒。");
        } else {
            DailyReminder.ensureChannel(this);
            if (Build.VERSION.SDK_INT>=33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED) {
                pendingMinute=minute;
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},REMINDER_PERMISSION);
                return;
            }
            if (!DailyReminder.permitted(this)) {
                reminderDenied();
                return;
            }
            if (DailyReminder.set(this,minute))
                note(String.format(Locale.ROOT,"每日 %02d:%02d 左右提醒复习，省电模式下可能延迟。",minute/60,minute%60));
            else note("系统未能安排提醒，请稍后重试。");
        }
        publishReminder();
    }

    private void reminderDenied() {
        DailyReminder.disable(this);
        publishReminder();
        if (!alive()) return;
        new AlertDialog.Builder(this)
            .setTitle("每日提醒未开启")
            .setMessage("请允许拾阶发送通知，并打开“每日复习”通知类别。返回后重新选择提醒时间。")
            .setNegativeButton("暂不开启",null)
            .setPositiveButton("前往系统设置",(dialog,which)->{
                try {
                    startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE,getPackageName()));
                } catch (RuntimeException e) {
                    note("请在手机设置中打开拾阶的通知权限。");
                }
            }).show();
    }

    @Override public void onRequestPermissionsResult(int request,String[] permissions,int[] results) {
        super.onRequestPermissionsResult(request,permissions,results);
        if (request==MIC_PERMISSION) {
            waitingForMic=false;
            if (pendingRecordPage==null) return;
            if (results.length>0 && results[0]==PackageManager.PERMISSION_GRANTED) {
                continueRecord();
            } else {
                pendingRecordPage=null;
                audio.error("未获得麦克风权限，无法录音。可在系统应用权限设置中开启。");
            }
            return;
        }
        if (request!=REMINDER_PERMISSION || pendingMinute<0) return;
        int minute=pendingMinute;
        pendingMinute=-1;
        if (results.length>0 && results[0]==PackageManager.PERMISSION_GRANTED && DailyReminder.permitted(this))
            setReminder(minute);
        else reminderDenied();
    }

    private void paint(boolean night) {
        dark=night;
        int bg=night ? NIGHT : PAPER;
        root.setBackgroundColor(bg);
        if (web!=null) web.setBackgroundColor(bg);
        getWindow().setStatusBarColor(bg);
        getWindow().setNavigationBarColor(Build.VERSION.SDK_INT < 27 ? GREEN : bg);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController bars = getWindow().getInsetsController();
            int flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS |
                        WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            if (bars!=null) bars.setSystemBarsAppearance(night ? 0 : flags,flags);
        } else {
            int flags=View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= 27) flags|=View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            getWindow().getDecorView().setSystemUiVisibility(night ? 0 : flags);
        }
    }

    private void refreshTheme() {
        final WebView source=web;
        if(source==null || !allowed(source.getUrl()))return;
        source.evaluateJavascript("document.documentElement.dataset.theme",result -> {
            if(source!=web || !alive())return;
            if ("\"dark\"".equals(result) && !dark) paint(true);
            if ("\"light\"".equals(result) && dark) paint(false);
        });
    }

    static boolean isDuolingoTarget(String url) {
        return DUOLINGO_WEB.equals(url);
    }

    private void openDuolingo() {
        try {
            Intent installed=getPackageManager().getLaunchIntentForPackage(DUOLINGO_PACKAGE);
            if (installed!=null && installed.getComponent()!=null &&
                    DUOLINGO_PACKAGE.equals(installed.getComponent().getPackageName())) {
                // A fresh launcher intent carries no copied URLs, web state, credentials or lesson data.
                Intent launch=Intent.makeMainActivity(installed.getComponent());
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(launch);
                return;
            }
        } catch (RuntimeException unavailable) { /* Missing or disabled. Open the official website. */ }
        try {
            Intent external=new Intent(Intent.ACTION_VIEW,Uri.parse(DUOLINGO_WEB));
            external.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(external);
        } catch (RuntimeException unavailable) {
            note("无法打开多邻国，请检查浏览器或应用是否可用。");
        }
    }

    private boolean navigate(WebView source, WebResourceRequest req) {
        if (source!=web) return true;
        String target=req.getUrl().toString();
        if (allowed(target)) return false;
        if (!req.isForMainFrame() || !allowed(source.getUrl()) || !"GET".equals(req.getMethod())) return true;
        // WebView does not always mark JavaScript navigation from a button as a gesture.
        boolean tapped=req.hasGesture() || (lastTap>0 && SystemClock.elapsedRealtime()-lastTap<1000);
        lastTap=0;
        if (!tapped || req.isRedirect()) return true;
        if (isDuolingoTarget(target)) {
            if (hasApp && resumed && hasWindowFocus() && errorPane==null && shell(source.getUrl())) {
                openDuolingo();
            }
        } else if ((target.startsWith("shijie://speak") || target.startsWith("shijie://audio")) &&
                shell(source.getUrl()) && hasApp && resumed && hasWindowFocus()) {
            String current=source.getUrl();
            AudioRequest command=AudioRequest.parse(target);
            source.post(() -> audioCommand(source,current,command));
        } else if (target.matches("shijie://reminder/?\\?minute=(-1|[0-9]{1,4})") && hasApp && shell(source.getUrl())) {
            int minute=Integer.parseInt(target.substring(target.indexOf('=')+1));
            if (minute<1440) setReminder(minute);
            else { note("请选择有效的提醒时间。"); publishReminder(); }
        } else if ((EXPORT_REQUEST.equals(target) || (EXPORT_REQUEST+"/").equals(target)) && hasApp && shell(source.getUrl())) {
            beginExport();
        } else {
            try {
                URI uri=new URI(target);
                if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost()==null ||
                    uri.getUserInfo()!=null || ORIGIN.getHost().equalsIgnoreCase(uri.getHost())) {
                    note("只支持安全的站外学习链接。");
                    return true;
                }
                Intent browser=new Intent(Intent.ACTION_VIEW, Uri.parse(target));
                browser.addCategory(Intent.CATEGORY_BROWSABLE);
                startActivity(browser);
            } catch (Exception e) { note("无法打开外部浏览器。"); }
        }
        return true;
    }

    @SuppressLint({"SetJavaScriptEnabled","ClickableViewAccessibility"})
    private void createBrowser() {
        root.removeAllViews();
        previousPageType=-1;
        hasApp=false;
        errorPane=null;
        web = new WebView(this);
        web.setBackgroundColor(dark?NIGHT:PAPER);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web,false);
        WebSettings settings=web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUserAgentString(settings.getUserAgentString()+" ShijieAndroid/"+Site.VERSION);
        web.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView source, WebResourceRequest request) {
                return navigate(source,request);
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                return filter(request);
            }
            @Override public void onPageStarted(WebView v,String url,android.graphics.Bitmap favicon) {
                if(v!=web)return;
                hasApp=false;
                lastTap=0;
                leavePractice();
                if(!allowed(url)) {
                    v.stopLoading();
                    showProblem("该页面不在学习站内，已停止打开。");
                    return;
                }
                hideProblem();
            }
            @Override public void doUpdateVisitedHistory(WebView v,String url,boolean reload) {
                if(v!=web || !allowed(url))return;
                if (audioPage!=null && !audioPage.equals(url)) leavePractice();
                audioPage=url;
            }
            @Override public void onPageFinished(WebView v,String url) {
                if (v!=web || errorPane!=null || !allowed(url) || !url.equals(v.getUrl())) return;
                CookieManager.getInstance().flush();
                refreshTheme();
                v.evaluateJavascript("!!document.getElementById('app')",result -> {
                    if(v!=web || !alive() || !allowed(v.getUrl()))return;
                    hasApp="true".equals(result);
                    // Only the login boundary resets history. Fragment routes need the back stack.
                    int type=hasApp ? 1 : 0;
                    if (previousPageType!=type) v.clearHistory();
                    previousPageType=type;
                    publishReminder();
                    audio.publish();
                    openReviewIfReady();
                });
            }
            @Override public void onReceivedError(WebView v,WebResourceRequest req,WebResourceError e) {
                if (v!=web || !req.isForMainFrame())return;
                String message;
                switch(e.getErrorCode()){
                    case ERROR_FAILED_SSL_HANDSHAKE: message="无法验证站点证书，请检查手机时间及网络。";break;
                    case ERROR_HOST_LOOKUP: message="未能解析学习站地址，请检查网络后重试。";break;
                    case ERROR_TIMEOUT: message="连接超时，请重新打开学习站。";break;
                    default: message="暂时连不上学习站。首次打开需要联网，已下载的内容可离线阅读。";
                }
                showProblem(message);
            }
            @Override public void onReceivedHttpError(WebView v,WebResourceRequest req,WebResourceResponse response) {
                if(v==web && req.isForMainFrame() && response.getStatusCode()>=400)
                    showProblem("学习站暂时无法打开，请稍后重试（HTTP "+response.getStatusCode()+"）。");
            }
            @Override public boolean onRenderProcessGone(WebView v,RenderProcessGoneDetail detail) {
                if (v==web) {
                    hasApp=false;
                    leavePractice();
                    root.removeView(v);
                    v.destroy();
                    web=null;
                    showProblem("页面需要重新加载，已保存的进度会保留。");
                }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient(){
            @Override public void onProgressChanged(WebView v,int n) {
                if(v!=web || loading==null)return;
                loading.setProgress(n);
                loading.setVisibility(n>=100 || errorPane!=null?View.GONE:View.VISIBLE);
            }
            @Override public boolean onShowFileChooser(WebView v,ValueCallback<Uri[]> callback,FileChooserParams params) {
                if(v!=web || !hasApp || !shell(v.getUrl()) || picker!=null || exporting ||
                   params.getMode()!=FileChooserParams.MODE_OPEN) return false;
                boolean json=false;
                for(String type:params.getAcceptTypes()) {
                    for(String value : type.split(",")) {
                        if ("application/json".equalsIgnoreCase(value.trim()) || ".json".equalsIgnoreCase(value.trim())) json=true;
                    }
                }
                if(!json)return false;
                picker=callback;
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_MIME_TYPES,new String[]{"application/json","text/plain","application/octet-stream"});
                try {startActivityForResult(i,IMPORT);}
                catch (RuntimeException e) { deliver(null);note("找不到系统文件选择器。"); }
                return true;
            }
        });
        web.setOnTouchListener((v,event)->{
            switch(event.getActionMasked()){
                case MotionEvent.ACTION_DOWN:
                    downY=event.getY();downX=event.getX();
                    canPull=web.getScrollY()==0 && downY<dp(74);
                    break;
                case MotionEvent.ACTION_POINTER_DOWN:
                case MotionEvent.ACTION_CANCEL:
                    canPull=false;break;
                case MotionEvent.ACTION_UP:
                    lastTap=SystemClock.elapsedRealtime();
                    if(canPull && web.getScrollY()==0 && event.getY()-downY>dp(125) &&
                            Math.abs(event.getX()-downX)<dp(52)) {
                        canPull=false;
                        new AlertDialog.Builder(this).setTitle("刷新学习页？")
                                .setMessage("未提交的输入可能丢失。")
                                .setNegativeButton("取消",null).setPositiveButton("刷新",(d,w)->retry()).show();
                    } else v.postDelayed(this::refreshTheme,180);
                    break;
            }
            return false;
        });
        root.addView(web,new FrameLayout.LayoutParams(FULL,FULL));
        loading = new ProgressBar(this,null,android.R.attr.progressBarStyleHorizontal);
        loading.setProgressTintList(ColorStateList.valueOf(0xff419578));
        loading.setVisibility(View.GONE);
        root.addView(loading,new FrameLayout.LayoutParams(FULL,dp(3),Gravity.TOP));
    }

    private void hideProblem() {
        if(errorPane!=null) root.removeView(errorPane);
        errorPane=null;
    }
    private void showProblem(String reason) {
        hideProblem();
        if(loading!=null)loading.setVisibility(View.GONE);
        errorPane=new LinearLayout(this);
        errorPane.setOrientation(LinearLayout.VERTICAL);
        errorPane.setGravity(Gravity.CENTER);
        errorPane.setPadding(dp(32),dp(20),dp(32),dp(20));
        errorPane.setBackgroundColor(dark?NIGHT:PAPER);
        errorPane.setClickable(true);
        ImageView icon=new ImageView(this);
        icon.setImageResource(getApplicationInfo().icon);
        errorPane.addView(icon,new LinearLayout.LayoutParams(dp(64),dp(64)));
        TextView title=new TextView(this);
        title.setText("拾阶");title.setTextSize(25);
        title.setTextColor(dark?Color.WHITE:GREEN);title.setPadding(0,dp(18),0,dp(8));
        errorPane.addView(title);
        TextView subtitle=new TextView(this);
        subtitle.setGravity(Gravity.CENTER);subtitle.setText(reason);subtitle.setTextSize(15);
        subtitle.setTextColor(dark?0xffcbdad4:0xff546961);subtitle.setPadding(0,0,0,dp(18));
        errorPane.addView(subtitle);
        Button retry=new Button(this);
        retry.setText("重新加载");retry.setTextSize(16);retry.setTextColor(Color.WHITE);
        GradientDrawable bg=new GradientDrawable();bg.setColor(GREEN);bg.setCornerRadius(dp(14));retry.setBackground(bg);
        retry.setOnClickListener(v->retry());
        errorPane.addView(retry,new LinearLayout.LayoutParams(dp(168),dp(48)));
        root.addView(errorPane,new FrameLayout.LayoutParams(FULL,FULL));
    }

    private void retry() {
        hideProblem();
        if(web==null)createBrowser();
        String page=web.getUrl();
        web.loadUrl(shell(page) ? page : HOME);
    }

    private void beginExport() {
        if(picker!=null || exporting)return;
        Intent i=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json");
        i.putExtra(Intent.EXTRA_TITLE,"拾阶-学习进度-"+new SimpleDateFormat("yyyy-MM-dd",Locale.ROOT).format(new Date())+".json");
        exporting=true;
        try { startActivityForResult(i,EXPORT); }
        catch (RuntimeException e) { exporting=false;note("无法打开系统文件保存器。"); }
    }

    private void deliver(Uri uri) {
        ValueCallback<Uri[]> callback=picker;
        picker=null;
        if(callback!=null)callback.onReceiveValue(uri==null?null:new Uri[]{uri});
    }
    private static boolean validBackup(String s) {
        if(s==null || s.length()>MAX_BACKUP)return false;
        try {
            JSONObject o=new JSONObject(s);
            return o.optJSONObject("cards")!=null && o.optJSONObject("plan")!=null && o.optJSONArray("checkins")!=null;
        }catch(Exception ignored){return false;}
    }
    private void importProgress(Uri uri) {
        io.execute(()->{
            boolean ok=false;
            try(InputStream in=getContentResolver().openInputStream(uri)) {
                if(in==null)throw new java.io.IOException();
                ByteArrayOutputStream out=new ByteArrayOutputStream();
                byte[] bytes=new byte[8192];int n;
                while((n=in.read(bytes))!=-1){
                    if(out.size()+n>MAX_BACKUP)throw new java.io.IOException();
                    out.write(bytes,0,n);
                }
                ok=validBackup(out.toString("UTF-8"));
            } catch(Exception ignored){}
            final boolean valid=ok;
            runOnUiThread(()->{
                if(!alive() || web==null || !shell(web.getUrl()) || !hasApp){deliver(null);return;}
                if(!valid)note("请选择拾阶导出的 JSON 学习进度文件。");
                deliver(valid?uri:null);
            });
        });
    }
    private void exportProgress(Uri uri) {
        final WebView source=web;
        source.evaluateJavascript("document.getElementById('app') && localStorage.getItem('study.v1')",value->{
            if(!alive() || source!=web || !shell(source.getUrl()) || !hasApp)return;
            io.execute(()->{
                String message="备份未保存，请检查存储位置。";
                try {
                    Object parsed=new JSONTokener(value).nextValue();
                    if(!(parsed instanceof String) || !validBackup((String)parsed))throw new java.io.IOException();
                    try(OutputStream out=getContentResolver().openOutputStream(uri,"wt")){
                        if(out==null)throw new java.io.IOException();
                        out.write(((String)parsed).getBytes(StandardCharsets.UTF_8));
                    }
                    message="学习进度已导出。";
                }catch(Exception ignored){}
                final String result=message;
                runOnUiThread(()->note(result));
            });
        });
    }
    @Override protected void onActivityResult(int request,int result,Intent data) {
        super.onActivityResult(request,result,data);
        if(request!=IMPORT && request!=EXPORT)return;
        if(request==EXPORT && !exporting)return;
        if(request==EXPORT)exporting=false;
        Uri uri=result==RESULT_OK && data!=null?data.getData():null;
        if(uri==null || !"content".equals(uri.getScheme()) || !hasApp || web==null || !shell(web.getUrl())){
            if(request==IMPORT)deliver(null);
            return;
        }
        if(request==IMPORT && picker!=null)importProgress(uri);else if(request==EXPORT)exportProgress(uri);
    }

    @Override public void onBackPressed(){
        if(web!=null && hasApp && errorPane==null && web.canGoBack()){
            WebBackForwardList stack=web.copyBackForwardList();
            int index=stack.getCurrentIndex()-1;
            if(index>=0 && shell(stack.getItemAtIndex(index).getUrl())) {web.goBack();return;}
        }
        super.onBackPressed();
    }

    @Override protected void onSaveInstanceState(Bundle state){
        if(web!=null && hasApp && shell(web.getUrl()))state.putString("route",web.getUrl());
        state.putBoolean("pendingReview",pendingReview);
        state.putInt("pendingMinute",pendingMinute);
        super.onSaveInstanceState(state);
    }
    @Override protected void onPause(){
        resumed=false;
        lastTap=0;
        if (audio!=null) audio.stop();
        CookieManager.getInstance().flush();
        if(web!=null)web.onPause();
        super.onPause();
    }
    @Override protected void onResume(){
        super.onResume();
        resumed=true;
        DailyReminder.restore(this,false);
        if(web!=null){web.onResume();refreshTheme();publishReminder();}
        if(audio!=null)audio.publish();
        continueRecord();
    }
    @Override protected void onStop(){
        pendingRecordPage=null;
        if(audio!=null)audio.stop();
        super.onStop();
    }
    @Override protected void onDestroy(){
        if(audio!=null)audio.release();
        deliver(null);
        io.shutdown();
        if(web!=null){
            root.removeView(web);
            web.stopLoading();
            web.setWebChromeClient(null);
            web.destroy();web=null;
        }
        super.onDestroy();
    }
}

package com.geminitogemini.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.OpenableColumns;
import android.text.InputType;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {

    private static final String PREFS_NAME = "gemini_app_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String ACTION_CHANGE_SERVER = "com.geminitogemini.app.ACTION_CHANGE_SERVER";
    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_AUDIO_PERMISSION = 1002;
    private static final long MAX_SHARE_FILE_BYTES = 20L * 1024L * 1024L;

    private FrameLayout rootLayout;
    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout setupContainer;
    private LinearLayout errorContainer;
    private EditText urlInput;
    private TextView errorDetailText;

    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingWebPermission;
    private volatile String pendingShareJson = null;
    private volatile boolean pageLoaded = false;

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.WHITE);
        setContentView(rootLayout);

        buildWebView();
        buildProgressBar();
        buildSetupView();
        buildErrorView();

        Intent intent = getIntent();
        if (intent != null && ACTION_CHANGE_SERVER.equals(intent.getAction())) {
            showSetupView(getSavedServerUrl());
            return;
        }

        handleShareIntentIfAny(intent);

        String savedUrl = getSavedServerUrl();
        if (savedUrl.isEmpty()) {
            showSetupView("");
        } else {
            loadServerUrl(savedUrl);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && ACTION_CHANGE_SERVER.equals(intent.getAction())) {
            showSetupView(getSavedServerUrl());
            return;
        }
        handleShareIntentIfAny(intent);
        String savedUrl = getSavedServerUrl();
        if (!savedUrl.isEmpty() && webView.getVisibility() != View.VISIBLE) {
            loadServerUrl(savedUrl);
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        ioExecutor.shutdownNow();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (setupContainer.getVisibility() == View.VISIBLE && !getSavedServerUrl().isEmpty()) {
            setupContainer.setVisibility(View.GONE);
            webView.setVisibility(View.VISIBLE);
            return;
        }
        if (webView != null && webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void buildWebView() {
        webView = new WebView(this);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.WHITE);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new AndroidShareBridge(), "GeminiAndroidBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";
                if (!scheme.equals("http") && !scheme.equals("https")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {
                    }
                    return true;
                }
                String saved = getSavedServerUrl();
                if (!saved.isEmpty()) {
                    try {
                        Uri base = Uri.parse(saved);
                        if (base.getHost() != null && !base.getHost().equalsIgnoreCase(uri.getHost())) {
                            startActivity(new Intent(Intent.ACTION_VIEW, uri));
                            return true;
                        }
                    } catch (Exception ignored) {
                    }
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded = true;
                progressBar.setVisibility(View.GONE);
                dispatchPendingShareToWeb();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    String msg = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && error != null && error.getDescription() != null)
                            ? error.getDescription().toString()
                            : "无法连接到服务器";
                    showErrorView(msg);
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                }
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                if (params != null && params.getAcceptTypes() != null && params.getAcceptTypes().length > 0) {
                    List<String> mimes = new ArrayList<>();
                    for (String t : params.getAcceptTypes()) {
                        if (t != null && !t.trim().isEmpty()) {
                            mimes.add(t.trim());
                        }
                    }
                    if (!mimes.isEmpty()) {
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
                    }
                }
                try {
                    startActivityForResult(Intent.createChooser(intent, "选择文件"), REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this, "无法打开系统文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (request == null) return;
                String[] resources = request.getResources();
                boolean wantsAudio = false;
                for (String r : resources) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) {
                        wantsAudio = true;
                    }
                }
                if (wantsAudio && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    pendingWebPermission = request;
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_AUDIO_PERMISSION);
                } else {
                    request.grant(resources);
                }
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            try {
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null) {
                    req.addRequestHeader("Cookie", cookie);
                }
                if (userAgent != null) {
                    req.addRequestHeader("User-Agent", userAgent);
                }
                String fileName = URLUtil.guessFileName(url, contentDisposition, mimetype);
                req.setTitle(fileName);
                req.setDescription("正在下载 Gemini 文件");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(req);
                    Toast.makeText(this, "开始下载：" + fileName, Toast.LENGTH_SHORT).show();
                }
            } catch (Exception e) {
                Toast.makeText(this, "下载失败：" + e.getMessage(), Toast.LENGTH_SHORT).show();
            }
        });

        rootLayout.addView(webView);
    }

    private void buildProgressBar() {
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3));
        lp.gravity = Gravity.TOP;
        progressBar.setLayoutParams(lp);
        progressBar.setMax(100);
        progressBar.setVisibility(View.GONE);
        rootLayout.addView(progressBar);
    }

    private void buildSetupView() {
        setupContainer = new LinearLayout(this);
        setupContainer.setOrientation(LinearLayout.VERTICAL);
        setupContainer.setGravity(Gravity.CENTER);
        setupContainer.setPadding(dp(28), dp(28), dp(28), dp(28));
        setupContainer.setBackgroundColor(Color.WHITE);
        setupContainer.setVisibility(View.GONE);

        TextView title = new TextView(this);
        title.setText("连接你的 Gemini 服务");
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        title.setTextColor(Color.parseColor("#1F1F1F"));
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(Gravity.CENTER);
        setupContainer.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("输入你自托管部署的 Gemini-to-Gemini 地址（支持内网 IP 或公网 HTTPS 域名）。\n配置完成后，可在微信、相册等任意应用中直接分享图片或文件到 Gemini。");
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        subtitle.setTextColor(Color.parseColor("#5F6368"));
        subtitle.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(12);
        subLp.bottomMargin = dp(24);
        subtitle.setLayoutParams(subLp);
        setupContainer.addView(subtitle);

        urlInput = new EditText(this);
        urlInput.setHint("例如：https://gemini.example.com");
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setSingleLine(true);
        urlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        urlInput.setTextColor(Color.parseColor("#1F1F1F"));
        urlInput.setHintTextColor(Color.parseColor("#9AA0A6"));
        urlInput.setPadding(dp(16), dp(14), dp(16), dp(14));
        GradientDrawable inputBg = new GradientDrawable();
        inputBg.setColor(Color.parseColor("#F4F6F8"));
        inputBg.setCornerRadius(dp(16));
        inputBg.setStroke(dp(1), Color.parseColor("#DADCE0"));
        urlInput.setBackground(inputBg);
        LinearLayout.LayoutParams inputLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        inputLp.bottomMargin = dp(18);
        urlInput.setLayoutParams(inputLp);
        setupContainer.addView(urlInput);

        Button saveBtn = new Button(this);
        saveBtn.setText("连接并进入 Gemini");
        saveBtn.setAllCaps(false);
        saveBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        saveBtn.setTextColor(Color.WHITE);
        GradientDrawable btnBg = new GradientDrawable();
        btnBg.setColor(Color.parseColor("#1A73E8"));
        btnBg.setCornerRadius(dp(24));
        saveBtn.setBackground(btnBg);
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48));
        saveBtn.setLayoutParams(btnLp);
        saveBtn.setOnClickListener(v -> {
            String normalized = normalizeServerUrl(urlInput.getText().toString());
            if (normalized.isEmpty()) {
                Toast.makeText(this, "请输入有效的 http:// 或 https:// 地址", Toast.LENGTH_SHORT).show();
                return;
            }
            saveServerUrl(normalized);
            loadServerUrl(normalized);
        });
        setupContainer.addView(saveBtn);

        TextView tip = new TextView(this);
        tip.setText("提示：后续可长按桌面 Gemini 图标点击「切换服务器地址」随时更改。");
        tip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tip.setTextColor(Color.parseColor("#80868B"));
        tip.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams tipLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tipLp.topMargin = dp(16);
        tip.setLayoutParams(tipLp);
        setupContainer.addView(tip);

        rootLayout.addView(setupContainer);
    }

    private void buildErrorView() {
        errorContainer = new LinearLayout(this);
        errorContainer.setOrientation(LinearLayout.VERTICAL);
        errorContainer.setGravity(Gravity.CENTER);
        errorContainer.setPadding(dp(28), dp(28), dp(28), dp(28));
        errorContainer.setBackgroundColor(Color.WHITE);
        errorContainer.setVisibility(View.GONE);

        TextView title = new TextView(this);
        title.setText("无法连接服务器");
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        title.setTextColor(Color.parseColor("#1F1F1F"));
        title.setTypeface(Typeface.DEFAULT_BOLD);
        errorContainer.addView(title);

        errorDetailText = new TextView(this);
        errorDetailText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        errorDetailText.setTextColor(Color.parseColor("#5F6368"));
        errorDetailText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        dlp.topMargin = dp(10);
        dlp.bottomMargin = dp(20);
        errorDetailText.setLayoutParams(dlp);
        errorContainer.addView(errorDetailText);

        Button retryBtn = new Button(this);
        retryBtn.setText("重新加载");
        retryBtn.setAllCaps(false);
        retryBtn.setTextColor(Color.WHITE);
        GradientDrawable rbg = new GradientDrawable();
        rbg.setColor(Color.parseColor("#1A73E8"));
        rbg.setCornerRadius(dp(24));
        retryBtn.setBackground(rbg);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46));
        rlp.bottomMargin = dp(12);
        retryBtn.setLayoutParams(rlp);
        retryBtn.setOnClickListener(v -> {
            String saved = getSavedServerUrl();
            if (!saved.isEmpty()) loadServerUrl(saved);
        });
        errorContainer.addView(retryBtn);

        Button switchBtn = new Button(this);
        switchBtn.setText("切换服务器地址");
        switchBtn.setAllCaps(false);
        switchBtn.setTextColor(Color.parseColor("#1A73E8"));
        GradientDrawable sbg = new GradientDrawable();
        sbg.setColor(Color.parseColor("#F1F3F4"));
        sbg.setCornerRadius(dp(24));
        switchBtn.setBackground(sbg);
        switchBtn.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46)));
        switchBtn.setOnClickListener(v -> showSetupView(getSavedServerUrl()));
        errorContainer.addView(switchBtn);

        rootLayout.addView(errorContainer);
    }

    private void showSetupView(String prefill) {
        if (prefill != null && !prefill.isEmpty()) {
            urlInput.setText(prefill);
            urlInput.setSelection(prefill.length());
        }
        errorContainer.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        setupContainer.setVisibility(View.VISIBLE);
    }

    private void showErrorView(String detail) {
        progressBar.setVisibility(View.GONE);
        errorDetailText.setText(detail != null ? detail : "请检查网络或服务器地址");
        setupContainer.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        errorContainer.setVisibility(View.VISIBLE);
    }

    private void loadServerUrl(String url) {
        setupContainer.setVisibility(View.GONE);
        errorContainer.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        pageLoaded = false;
        webView.loadUrl(url);
    }

    private String getSavedServerUrl() {
        SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        return sp.getString(KEY_SERVER_URL, "").trim();
    }

    private void saveServerUrl(String url) {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putString(KEY_SERVER_URL, url)
                .apply();
    }

    private String normalizeServerUrl(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.isEmpty()) return "";
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "https://" + s;
        }
        try {
            Uri uri = Uri.parse(s);
            if (uri.getHost() == null || uri.getHost().trim().isEmpty()) {
                return "";
            }
            return s;
        } catch (Exception e) {
            return "";
        }
    }

    private void handleShareIntentIfAny(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (action == null) return;
        boolean isSend = Intent.ACTION_SEND.equals(action);
        boolean isSendMulti = Intent.ACTION_SEND_MULTIPLE.equals(action);
        boolean isView = Intent.ACTION_VIEW.equals(action);
        if (!isSend && !isSendMulti && !isView) return;

        final String sharedText = intent.getStringExtra(Intent.EXTRA_TEXT);
        final List<Uri> uris = new ArrayList<>();

        if (isView) {
            Uri data = intent.getData();
            if (data != null) uris.add(data);
        } else if (isSend) {
            Uri stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (stream != null) uris.add(stream);
        } else if (isSendMulti) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }

        if (uris.isEmpty() && intent.getClipData() != null) {
            ClipData cd = intent.getClipData();
            for (int i = 0; i < cd.getItemCount(); i++) {
                Uri u = cd.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }

        if (uris.isEmpty() && (sharedText == null || sharedText.trim().isEmpty())) {
            return;
        }

        final String fallbackMime = intent.getType() != null ? intent.getType() : "application/octet-stream";

        ioExecutor.execute(() -> {
            try {
                JSONObject payload = new JSONObject();
                if (sharedText != null && !sharedText.trim().isEmpty()) {
                    payload.put("text", sharedText.trim());
                }
                JSONArray filesArr = new JSONArray();
                int idx = 0;
                for (Uri uri : uris) {
                    idx++;
                    JSONObject item = readUriAsFileJson(uri, fallbackMime, idx);
                    if (item != null) {
                        filesArr.put(item);
                    }
                }
                payload.put("files", filesArr);
                pendingShareJson = payload.toString();
                runOnUiThread(() -> {
                    if (getSavedServerUrl().isEmpty()) {
                        Toast.makeText(this, "请先填写服务器地址，保存后将自动导入分享内容", Toast.LENGTH_LONG).show();
                    } else if (pageLoaded) {
                        dispatchPendingShareToWeb();
                    }
                });
            } catch (Exception e) {
                runOnUiThread(() ->
                        Toast.makeText(this, "读取分享文件失败：" + e.getMessage(), Toast.LENGTH_SHORT).show());
            }
        });
    }

    private JSONObject readUriAsFileJson(Uri uri, String fallbackMime, int index) {
        if (uri == null) return null;
        try {
            String mime = getContentResolver().getType(uri);
            if (mime == null || mime.trim().isEmpty() || mime.equals("*/*")) {
                mime = (fallbackMime != null && !fallbackMime.equals("*/*"))
                        ? fallbackMime
                        : "application/octet-stream";
            }
            String displayName = queryDisplayName(uri);
            if (displayName == null || displayName.trim().isEmpty()) {
                String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
                if (ext == null || ext.isEmpty()) ext = mime.startsWith("image/") ? "jpg" : "bin";
                displayName = "shared_" + index + "." + ext;
            }
            if (mime.equals("application/octet-stream") && displayName.contains(".")) {
                String ext = displayName.substring(displayName.lastIndexOf('.') + 1).toLowerCase();
                String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (guessed != null && !guessed.isEmpty()) mime = guessed;
            }

            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) return null;
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                long total = 0;
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > MAX_SHARE_FILE_BYTES) {
                        runOnUiThread(() ->
                                Toast.makeText(this, "单个分享文件不能超过 20MB", Toast.LENGTH_SHORT).show());
                        return null;
                    }
                    bos.write(buf, 0, n);
                }
                String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                JSONObject obj = new JSONObject();
                obj.put("name", displayName);
                obj.put("mimeType", mime);
                obj.put("base64", b64);
                return obj;
            }
        } catch (Exception e) {
            return null;
        }
    }

    private String queryDisplayName(Uri uri) {
        Cursor cursor = null;
        try {
            cursor = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) return cursor.getString(idx);
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) cursor.close();
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "";
    }

    private void dispatchPendingShareToWeb() {
        if (pendingShareJson == null || webView == null) return;
        final String js =
                "(function(){" +
                "  try {" +
                "    var raw = window.GeminiAndroidBridge && window.GeminiAndroidBridge.consumePendingShare();" +
                "    if (!raw) return;" +
                "    var payload = JSON.parse(raw);" +
                "    if (typeof window.__geminiReceiveNativeShare === 'function') {" +
                "      window.__geminiReceiveNativeShare(payload);" +
                "    } else {" +
                "      window.__geminiPendingNativeShare = payload;" +
                "    }" +
                "  } catch (e) {}" +
                "})();";
        webView.evaluateJavascript(js, null);
    }

    private class AndroidShareBridge {
        @JavascriptInterface
        public String consumePendingShare() {
            String out = pendingShareJson;
            pendingShareJson = null;
            return out != null ? out : "";
        }

        @JavascriptInterface
        public void openServerSettings() {
            runOnUiThread(() -> showSetupView(getSavedServerUrl()));
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE_CHOOSER && filePathCallback != null) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    ClipData cd = data.getClipData();
                    results = new Uri[cd.getItemCount()];
                    for (int i = 0; i < cd.getItemCount(); i++) {
                        results[i] = cd.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_AUDIO_PERMISSION && pendingWebPermission != null) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                pendingWebPermission.grant(pendingWebPermission.getResources());
            } else {
                pendingWebPermission.deny();
            }
            pendingWebPermission = null;
        }
    }
}

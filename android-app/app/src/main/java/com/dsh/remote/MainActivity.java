package com.dsh.remote;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.*;
import android.text.InputType;
import android.view.*;
import android.webkit.*;
import android.widget.*;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;

public final class MainActivity extends Activity implements TunnelService.Listener {
    private TunnelService service;
    private boolean bound;
    private EditText host, sshPort, user, password, remotePort;
    private TextView status;
    private Button connect, disconnect;
    private WebView web;
    private View harnessPane, setupPane, workspacePane;
    private String preferredHarness;
    private Button resumeWorkspace, retryWorkspace;
    private TextView workspaceStatus, backgroundStatus;
    private static final Map<String, String> CONSOLE_RESPONSE_HEADERS = new HashMap<>();
    static {
        CONSOLE_RESPONSE_HEADERS.put("Cache-Control", "no-store");
        CONSOLE_RESPONSE_HEADERS.put("X-Content-Type-Options", "nosniff");
        CONSOLE_RESPONSE_HEADERS.put("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
        CONSOLE_RESPONSE_HEADERS.put("X-Frame-Options", "DENY");
    }
    // Requests are intercepted off the UI thread.
    private volatile int tunnelPort;
    private volatile int displayedPort;
    private boolean tunnelAvailable() { return tunnelPort > 0; }
    private boolean hasConnected;
    private enum WorkspacePage { IDLE, REQUESTED, LOADING, READY, FAILED }
    private WorkspacePage workspacePage = WorkspacePage.IDLE;
    private boolean targetChanged, tunnelRetrying;
    private String connectionTarget, loadedTarget;
    private AlertDialog hostKeyDialog;
    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) { service = ((TunnelService.LocalBinder) binder).service(); service.setListener(MainActivity.this); }
        @Override public void onServiceDisconnected(ComponentName name) { service = null; onStatus("Disconnected", 0); }
    };
    @Override public void onCreate(Bundle state) {
        super.onCreate(state); getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE); buildUi();
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
    }
    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        harnessPane = buildHarnessPicker(); harnessPane.setVisibility(View.GONE);
        setupPane = buildSetup();
        workspacePane = buildWorkspace(); workspacePane.setVisibility(View.GONE);
        for (View pane : new View[]{harnessPane, setupPane, workspacePane}) {
            root.addView(pane, new FrameLayout.LayoutParams(-1, -1));
        }
        setContentView(root);
    }
    private View buildHarnessPicker() {
        LinearLayout page = vertical();
        page.setBackgroundColor(paper);

        FrameLayout brand = new FrameLayout(this);
        FrameLayout iconTile = new FrameLayout(this);
        iconTile.setBackgroundResource(R.drawable.ic_harness_brand_plate);
        iconTile.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        ImageView icon = new ImageView(this);
        icon.setImageResource(R.drawable.ic_launcher_foreground);
        icon.setTranslationY(-dp(5));
        iconTile.addView(icon, new FrameLayout.LayoutParams(-1, -1));
        brand.addView(iconTile, new FrameLayout.LayoutParams(dp(108), dp(108), Gravity.CENTER));
        page.addView(brand, new LinearLayout.LayoutParams(-1, 0, 1f));

        ScrollView products = new ScrollView(this);
        products.setFillViewport(true);
        LinearLayout panel = vertical();
        panel.setPadding(dp(24), dp(16), dp(24), dp(24));
        panel.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout options = vertical();
        int width = Math.min(dp(440), getResources().getDisplayMetrics().widthPixels - dp(48));
        panel.addView(options, new LinearLayout.LayoutParams(width, -2));
        TextView heading = label("选择 Harness", 24, ink);
        heading.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        options.addView(heading);
        space(options, 18);
        addHarnessOption(options, "DSH", "dsh");
        space(options, 12);
        addHarnessOption(options, "pi", "pi");
        products.addView(panel, new ScrollView.LayoutParams(-1, -2));
        page.addView(products, new LinearLayout.LayoutParams(-1, 0, 2f));
        return page;
    }
    private void addHarnessOption(LinearLayout options, String name, String engine) {
        Button option = action(name, false);
        option.setTextColor(ink);
        option.setTextSize(18);
        option.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
        option.setPadding(dp(20), 0, dp(20), 0);
        option.setBackground(new android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf(0x224d6bfe),
                surface(Color.WHITE, Color.rgb(211, 220, 242), 14), null));
        option.setOnClickListener(v -> {
            if (!tunnelAvailable()) {
                showSetup();
                return;
            }
            preferredHarness = engine;
            showWorkspace();
        });
        options.addView(option, new LinearLayout.LayoutParams(-1, dp(64)));
    }
    private final int paper = Color.rgb(248, 250, 255), ink = Color.rgb(37, 48, 74), muted = Color.rgb(104, 116, 141), accent = Color.rgb(77, 107, 254);
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    private android.graphics.drawable.GradientDrawable surface(int color, int border, int radius) {
        android.graphics.drawable.GradientDrawable shape = new android.graphics.drawable.GradientDrawable(); shape.setColor(color); shape.setCornerRadius(dp(radius)); if (border != 0) shape.setStroke(dp(1), border); return shape;
    }
    private TextView label(String text, int size, int color) { TextView view = new TextView(this); view.setText(text); view.setTextSize(size); view.setTextColor(color); return view; }
    private LinearLayout vertical() { LinearLayout view = new LinearLayout(this); view.setOrientation(LinearLayout.VERTICAL); return view; }
    private void space(LinearLayout parent, int height) { parent.addView(new View(this), new LinearLayout.LayoutParams(1, dp(height))); }
    private void section(LinearLayout parent, String title, String detail) {
        TextView heading = label(title, 15, ink); heading.setTypeface(android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD)); parent.addView(heading);
        if (detail != null) { space(parent, 5); TextView help = label(detail, 12, muted); help.setLineSpacing(dp(2), 1); parent.addView(help); } space(parent, 14);
    }
    private Button action(String text, boolean primary) {
        Button view = new Button(this); view.setText(text); view.setAllCaps(false); view.setTextSize(14); view.setTypeface(android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD)); view.setTextColor(primary ? Color.WHITE : accent); view.setMinHeight(dp(48));
        view.setBackground(surface(primary ? Color.rgb(70, 100, 242) : Color.rgb(222, 225, 235), primary ? 0 : Color.rgb(193, 198, 218), 10)); view.setPadding(dp(12), dp(8), dp(12), dp(8)); return view;
    }
    private View buildSetup() {
        ScrollView scroll = new ScrollView(this) {
            @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) {
                super.onSizeChanged(w, h, oldw, oldh);
                if (getChildCount() > 0 && getChildAt(0) instanceof LinearLayout) {
                    LinearLayout container = (LinearLayout) getChildAt(0);
                    if (container.getChildCount() > 0) { View panel = container.getChildAt(0); android.view.ViewGroup.LayoutParams params = panel.getLayoutParams(); int available = Math.min(Math.max(0, w - dp(32)), dp(480)); if (params.width != available) { params.width = available; panel.setLayoutParams(params); } }
                }
            }
        }; scroll.setFocusableInTouchMode(true); scroll.setFillViewport(true); scroll.setBackgroundColor(paper); scroll.setClipToPadding(false);
        LinearLayout outer = vertical(); outer.setGravity(Gravity.CENTER_HORIZONTAL); outer.setPadding(dp(16), dp(24), dp(16), dp(22)); scroll.addView(outer, new ScrollView.LayoutParams(-1, -2));
        LinearLayout page = vertical(); LinearLayout.LayoutParams width = new LinearLayout.LayoutParams(Math.min(getResources().getDisplayMetrics().widthPixels - dp(32), dp(480)), -2); outer.addView(page, width);
        TextView title = label("连接你的工作空间", 26, ink); title.setTypeface(android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD)); page.addView(title); space(page, 8);
        TextView intro = label("通过 SSH 安全连接电脑，继续你的会话。", 14, muted); intro.setLineSpacing(dp(2), 1); page.addView(intro); space(page, 20);
        LinearLayout card = vertical(); card.setPadding(dp(16), dp(18), dp(16), dp(16)); card.setBackground(surface(Color.WHITE, Color.rgb(222, 225, 235), 16)); page.addView(card);
        section(card, "连接信息", "填写运行 DSH 控制台的电脑信息");
        host = field(card, "主机地址", "例如：10.0.0.2 或主机名", "", false, false);
        user = field(card, "SSH 用户名", "电脑的 SSH 登录用户名", "", false, false);
        password = field(card, "SSH 密码", "输入密码", "", false, true); password.setSaveEnabled(false); password.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        TextView privacy = label("密码仅用于本次连接，不保存在设备中。", 11, muted); card.addView(privacy); space(card, 14);
        LinearLayout portRow = new LinearLayout(this); portRow.setOrientation(LinearLayout.HORIZONTAL); card.addView(portRow);
        LinearLayout sshGroup = vertical(), consoleGroup = vertical(); LinearLayout.LayoutParams left = new LinearLayout.LayoutParams(0, -2, 1); left.setMarginEnd(dp(8)); portRow.addView(sshGroup, left); LinearLayout.LayoutParams right = new LinearLayout.LayoutParams(0, -2, 1); right.setMarginStart(dp(8)); portRow.addView(consoleGroup, right);
        sshPort = field(sshGroup, "SSH 端口", "22", "22", true, false); remotePort = field(consoleGroup, "控制台端口", "8787", "8787", true, false);
        status = label("准备连接", 12, muted); status.setPadding(dp(12), dp(9), dp(12), dp(9)); status.setBackground(surface(Color.rgb(222, 225, 235), 0, 8)); status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE); card.addView(status); space(card, 14);
        connect = action("连接工作空间", true); card.addView(connect, new LinearLayout.LayoutParams(-1, dp(48))); connect.setOnClickListener(v -> begin()); space(card, 8);
        LinearLayout controls = new LinearLayout(this); disconnect = action("断开连接", false); disconnect.setEnabled(false); resumeWorkspace = action("返回会话", false); resumeWorkspace.setVisibility(View.GONE); resumeWorkspace.setOnClickListener(v -> continueWorkspace()); disconnect.setOnClickListener(v -> { if (service != null) service.disconnect(); });
        LinearLayout.LayoutParams dis = new LinearLayout.LayoutParams(0, dp(44), 1); dis.setMarginEnd(dp(4)); controls.addView(disconnect, dis); LinearLayout.LayoutParams resume = new LinearLayout.LayoutParams(0, dp(44), 1); resume.setMarginStart(dp(4)); controls.addView(resumeWorkspace, resume); card.addView(controls);
        space(page, 16); LinearLayout background = vertical(); background.setPadding(dp(14), dp(14), dp(14), dp(14)); background.setBackground(surface(Color.rgb(222, 225, 235), 0, 14)); page.addView(background);
        TextView bgTitle = label("后台连接", 14, ink); bgTitle.setTypeface(android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD)); background.addView(bgTitle); space(background, 6);
        backgroundStatus = label("正在检查电池设置…", 12, muted); background.addView(backgroundStatus); space(background, 10);
        Button backgroundSettings = action("后台保活设置", false); background.addView(backgroundSettings, new LinearLayout.LayoutParams(-1, dp(44)));
        backgroundSettings.setOnClickListener(v -> { try { startActivity(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (ActivityNotFoundException e) { startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))); } }); space(background, 10);
        TextView help = label("允许后台运行可改善锁屏后的连接稳定性。保活会增加耗电；系统强制停止后需重新连接。", 11, muted); help.setLineSpacing(dp(3), 1); background.addView(help);
        space(page, 16); TextView footer = label("首次连接时，请核对电脑的 SSH 主机指纹。", 11, muted); footer.setGravity(Gravity.CENTER); page.addView(footer);
        password.setOnEditorActionListener((v, actionId, event) -> { if (actionId == android.view.inputmethod.EditorInfo.IME_ACTION_DONE) { begin(); return true; } return false; });
        return scroll;
    }
    @Override protected void onResume() { super.onResume(); if (backgroundStatus != null) { boolean unrestricted = getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName()); backgroundStatus.setText(unrestricted ? "后台状态：已不受系统电池优化限制" : "后台状态：系统电池优化仍启用，可在下方设置调整"); } }
    private View buildWorkspace() {
        LinearLayout page = new LinearLayout(this); page.setOrientation(LinearLayout.VERTICAL);
        page.setBackgroundColor(paper);
        workspaceStatus = label("正在打开会话…", 14, ink);
        workspaceStatus.setPadding(dp(16), dp(16), dp(16), dp(8));
        workspaceStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        page.addView(workspaceStatus);
        retryWorkspace = action("重试打开会话", true);
        retryWorkspace.setOnClickListener(v -> retryWorkspacePage());
        retryWorkspace.setVisibility(View.GONE);
        LinearLayout.LayoutParams retryLayout = new LinearLayout.LayoutParams(-2, -2);
        retryLayout.setMarginStart(dp(16));
        page.addView(retryWorkspace, retryLayout);
        web = new WebView(this); web.getSettings().setJavaScriptEnabled(true); web.getSettings().setDomStorageEnabled(true); web.getSettings().setAllowFileAccess(false); web.getSettings().setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                return loadConsoleResource(request);
            }
            @Override public void onPageStarted(WebView v, String url, android.graphics.Bitmap icon) {
                if (preferredHarness == null || !isConsole(Uri.parse(url))) return;
                workspacePage = WorkspacePage.LOADING;
                renderWorkspacePage();
            }
            @Override public void onPageFinished(WebView v, String url) {
                if (workspacePage != WorkspacePage.LOADING || !isConsole(Uri.parse(url))) return;
                workspacePage = WorkspacePage.READY;
                renderWorkspacePage();
                notifyPageOfTunnelState();
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                recordWorkspaceLoadFailure(request);
            }
            @Override public void onReceivedHttpError(WebView v, WebResourceRequest request, WebResourceResponse response) {
                recordWorkspaceLoadFailure(request);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri uri = r.getUrl();
                if (r.isForMainFrame() && r.hasGesture() && !isConsole(uri) && ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()))) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (ActivityNotFoundException ignored) { Toast.makeText(MainActivity.this, "未找到可打开链接的浏览器", Toast.LENGTH_SHORT).show(); }
                    return true;
                }
                return handleNavigation(uri, r.isForMainFrame());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, String url) { return handleNavigation(Uri.parse(url), true); }
        }); page.addView(web, new LinearLayout.LayoutParams(-1, 0, 1)); return page;
    }
    private EditText field(LinearLayout form, String title, String hint, String value, boolean numeric, boolean secret) {
        TextView caption = label(title, 12, ink); caption.setTypeface(android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD)); form.addView(caption); space(form, 6);
        LinearLayout inputRow = new LinearLayout(this); inputRow.setGravity(Gravity.CENTER_VERTICAL); android.graphics.drawable.StateListDrawable inputBackground = new android.graphics.drawable.StateListDrawable(); inputBackground.addState(new int[]{android.R.attr.state_activated}, surface(Color.WHITE, accent, 10)); inputBackground.addState(new int[]{}, surface(Color.rgb(222, 225, 235), Color.rgb(193, 198, 218), 10)); inputRow.setBackground(inputBackground);
        EditText input = new EditText(this); input.setHint(hint); input.setText(value); input.setTextSize(14); input.setTextColor(ink); input.setHintTextColor(muted); input.setSingleLine(true); input.setBackgroundColor(Color.TRANSPARENT); input.setPadding(dp(12), dp(10), dp(8), dp(10)); input.setSelectAllOnFocus(numeric); input.setContentDescription(title); input.setId(View.generateViewId()); caption.setLabelFor(input.getId()); input.setOnFocusChangeListener((v, focused) -> inputRow.setActivated(focused));
        input.setInputType(numeric ? InputType.TYPE_CLASS_NUMBER : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS); input.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_NEXT);
        if (secret) { input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS); input.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_DONE); }
        inputRow.addView(input, new LinearLayout.LayoutParams(0, dp(48), 1));
        if (secret) { Button reveal = new Button(this); reveal.setText("显示"); reveal.setTextSize(11); reveal.setAllCaps(false); reveal.setTypeface(android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD)); reveal.setTextColor(accent); reveal.setBackgroundColor(Color.TRANSPARENT); reveal.setContentDescription("显示密码"); inputRow.addView(reveal, new LinearLayout.LayoutParams(dp(60), dp(44))); reveal.setOnClickListener(v -> { boolean hidden = input.getTransformationMethod() instanceof android.text.method.PasswordTransformationMethod; input.setTransformationMethod(hidden ? android.text.method.HideReturnsTransformationMethod.getInstance() : android.text.method.PasswordTransformationMethod.getInstance()); reveal.setText(hidden ? "隐藏" : "显示"); reveal.setContentDescription(hidden ? "隐藏密码" : "显示密码"); input.setSelection(input.length()); }); }
        form.addView(inputRow, new LinearLayout.LayoutParams(-1, dp(48))); space(form, 13); return input;
    }
    private boolean isConsole(Uri uri) {
        int port = displayedPort;
        return port > 0 && "http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost()) && uri.getPort() == port && uri.getUserInfo() == null;
    }
    private WebResourceResponse loadConsoleResource(WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!isConsole(uri)) return "127.0.0.1".equals(uri.getHost()) ? consoleError(404, "Not Found") : null;
        String path = uri.getEncodedPath();
        if (!request.isForMainFrame() && path != null && path.startsWith("/api/")) {
            // Keep the original HTTP origin so cookies, CSRF, and streaming use the existing API contract.
            if (tunnelPort == uri.getPort()) return null;
            return consoleError(503, "Service Unavailable");
        }
        if (!"GET".equals(request.getMethod())) return consoleError(405, "Method Not Allowed");
        String file;
        String mime;
        switch (path == null ? "" : path) {
            case "", "/", "/index.html" -> { file = "index.html"; mime = "text/html"; }
            case "/style.css" -> { file = "style.css"; mime = "text/css"; }
            case "/app.js" -> { file = "app.js"; mime = "text/javascript"; }
            case "/gsap.min.js" -> { file = "gsap.min.js"; mime = "text/javascript"; }
            default -> { return consoleError(404, "Not Found"); }
        }
        try {
            return new WebResourceResponse(mime, "UTF-8", 200, "OK", CONSOLE_RESPONSE_HEADERS, getAssets().open("console/" + file));
        } catch (IOException error) {
            return consoleError(500, "Internal Server Error");
        }
    }
    private WebResourceResponse consoleError(int status, String reason) {
        return new WebResourceResponse("text/plain", "UTF-8", status, reason, CONSOLE_RESPONSE_HEADERS, new ByteArrayInputStream(new byte[0]));
    }
    private boolean handleNavigation(Uri uri, boolean mainFrame) {
        if (isConsole(uri) && "/__app/connection-settings".equals(uri.getPath()) && uri.getQuery() == null && uri.getFragment() == null) {
            if (mainFrame) { ((android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(web.getWindowToken(), 0); showSetup(); }
            return true;
        }
        return !isConsole(uri);
    }
    private void begin() {
        if (service == null) { status.setText("服务尚未准备好，请稍后再试。"); return; }
        if (!connect.isEnabled()) return;
        if (!required(host, "请输入主机地址") || !required(user, "请输入 SSH 用户名") || !required(password, "请输入 SSH 密码")) return;
        int sp = port(sshPort), rp = port(remotePort); if (sp == 0 || rp == 0) return;
        String hostname = host.getText().toString().trim(), username = user.getText().toString().trim(), secret = password.getText().toString(); password.setText("");
        ((android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(password.getWindowToken(), 0);
        String target = hostname + "\n" + sp + "\n" + username + "\n" + rp;
        targetChanged = hasConnected && (loadedTarget == null || !loadedTarget.equals(target)); connectionTarget = target;
        updateWorkspaceEntry();
        connect.setEnabled(false); startForegroundService(new Intent(this, TunnelService.class)); service.connect(hostname, sp, username, secret, rp);
    }
    private boolean required(EditText field, String message) { if (!field.getText().toString().trim().isEmpty()) { field.setError(null); return true; } field.setError(message); field.requestFocus(); return false; }
    private int port(EditText field) { try { int value = Integer.parseInt(field.getText().toString()); if (value >= 1 && value <= 65535) { field.setError(null); return value; } } catch (NumberFormatException ignored) {} field.setError("端口应为 1–65535"); field.requestFocus(); return 0; }
    private void showSetup() {
        harnessPane.setVisibility(View.GONE);
        setupPane.setVisibility(View.VISIBLE);
        workspacePane.setVisibility(View.GONE);
        setupPane.requestFocus();
    }
    private void continueWorkspace() {
        if (preferredHarness != null && !targetChanged) showWorkspace();
        else if (tunnelAvailable() && !targetChanged) showHarnessPicker();
    }
    private void showHarnessPicker() {
        setupPane.setVisibility(View.GONE);
        workspacePane.setVisibility(View.GONE);
        harnessPane.setVisibility(View.VISIBLE);
    }
    private void updateWorkspaceEntry() {
        boolean hasWorkspace = preferredHarness != null;
        boolean canContinue = !targetChanged && (hasWorkspace || tunnelAvailable());
        resumeWorkspace.setText(hasWorkspace ? "返回会话" : "选择会话引擎");
        resumeWorkspace.setVisibility(canContinue ? View.VISIBLE : View.GONE);
        if (tunnelAvailable()) status.setText(hasWorkspace ? "已连接，可以返回会话" : "已连接，请选择会话引擎");
    }
    private void showWorkspace() {
        harnessPane.setVisibility(View.GONE);
        setupPane.setVisibility(View.GONE);
        workspacePane.setVisibility(View.VISIBLE);
        retryWorkspacePage();
        updateWorkspaceEntry();
    }
    private void retryWorkspacePage() {
        if (workspacePage == WorkspacePage.IDLE || workspacePage == WorkspacePage.FAILED) loadWorkspacePage();
        else renderWorkspacePage();
    }
    private void loadWorkspacePage() {
        workspacePage = WorkspacePage.REQUESTED;
        renderWorkspacePage();
        web.loadUrl("http://127.0.0.1:" + displayedPort + "/");
    }
    private void recordWorkspaceLoadFailure(WebResourceRequest request) {
        if (preferredHarness == null || !request.isForMainFrame() || !isConsole(request.getUrl())) return;
        workspacePage = WorkspacePage.FAILED;
        renderWorkspacePage();
    }
    private void renderWorkspacePage() {
        boolean ready = workspacePage == WorkspacePage.READY;
        boolean canRetry = workspacePage == WorkspacePage.FAILED;
        web.setVisibility(ready ? View.VISIBLE : View.INVISIBLE);
        workspaceStatus.setVisibility(ready ? View.GONE : View.VISIBLE);
        retryWorkspace.setVisibility(canRetry ? View.VISIBLE : View.GONE);
        if (ready) return;
        workspaceStatus.setText(canRetry ? "会话页面加载失败，可以重试打开。" : "正在打开会话…");
    }
    private void notifyPageOfTunnelState() {
        if (workspacePage != WorkspacePage.READY) return;
        String harness = "pi".equals(preferredHarness) ? "'pi'" : "'dsh'";
        web.evaluateJavascript("document.documentElement.setAttribute('data-native-shell','android');window.dispatchEvent(new CustomEvent('dsh-tunnel-state',{detail:{online:" + tunnelAvailable() + ",retrying:" + tunnelRetrying + ",harness:" + harness + "}}))", null);
    }
    @Override protected void onStart() { super.onStart(); bound = bindService(new Intent(this, TunnelService.class), connection, BIND_AUTO_CREATE); }
    @Override protected void onStop() { if (service != null) service.setListener(null); if (hostKeyDialog != null) { hostKeyDialog.cancel(); hostKeyDialog = null; } if (bound) { unbindService(connection); bound = false; service = null; } super.onStop(); }
    @Override protected void onDestroy() { if (web != null) web.destroy(); super.onDestroy(); }
    @Override public void onStatus(String text, int port) {
        if (text.startsWith("Disconnected") && hostKeyDialog != null) { hostKeyDialog.dismiss(); hostKeyDialog = null; }
        connect.setEnabled(port == 0 && text.startsWith("Disconnected"));
        disconnect.setEnabled(!text.startsWith("Disconnected"));
        boolean wasConnected = tunnelAvailable();
        tunnelPort = port;
        tunnelRetrying = port == 0 && (text.startsWith("Connecting") || text.startsWith("Reconnecting"));
        if (port > 0) {
            boolean newTarget = !hasConnected || displayedPort != port || targetChanged;
            hasConnected = true;
            displayedPort = port;
            targetChanged = false;
            loadedTarget = connectionTarget;
            if (newTarget) {
                preferredHarness = null;
                workspacePage = WorkspacePage.IDLE;
                web.stopLoading();
            }
            if (preferredHarness != null) retryWorkspacePage();
            else if (newTarget || !wasConnected) {
                ((android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(password.getWindowToken(), 0);
                showHarnessPicker();
            }
        } else {
            if (harnessPane.getVisibility() == View.VISIBLE) showSetup();
            renderWorkspacePage();
        }
        if (port == 0) status.setText(text.startsWith("Reconnecting") ? "正在后台恢复连接…"
                : text.startsWith("Connecting") ? "正在建立安全连接…" : "连接已断开，请检查连接信息后重试。");
        updateWorkspaceEntry();
        // Healthy documents retain their route, transcript and draft while the tunnel recovers.
        notifyPageOfTunnelState();
    }
    @Override public void onBackPressed() {
        if (workspacePane.getVisibility() == View.VISIBLE || harnessPane.getVisibility() == View.VISIBLE) showSetup();
        else if (resumeWorkspace.getVisibility() == View.VISIBLE) continueWorkspace();
        else super.onBackPressed();
    }
    @Override public void onHostKey(String endpoint, String algorithm, String fingerprint, TunnelService.Decision decision) { hostKeyDialog = new AlertDialog.Builder(this).setTitle("核对 SSH 主机指纹").setMessage("请通过可信渠道核对后再接受。\n\n" + endpoint + "\n" + algorithm + "\n" + fingerprint).setPositiveButton("信任此密钥", (d, w) -> decision.answer(true)).setNegativeButton("拒绝", (d, w) -> decision.answer(false)).setOnCancelListener(d -> decision.answer(false)).show(); }
}

package com.dsh.remote;

import android.app.*;
import android.content.*;
import android.os.*;
import android.net.wifi.WifiManager;
import android.util.Base64;
import com.jcraft.jsch.*;
import java.security.MessageDigest;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public final class TunnelService extends Service {
    public interface Listener {
        void onStatus(String text, int localPort);
        void onHostKey(String endpoint, String algorithm, String fingerprint, Decision decision);
    }
    public interface Decision { void answer(boolean accept); }
    private static final String CHANNEL = "ssh_tunnel";
    private static final String STOP = "com.dsh.remote.STOP";
    private final IBinder binder = new LocalBinder();
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile Listener listener;
    private volatile Session session;
    private volatile int generation;
    private Thread worker;
    private PowerManager.WakeLock cpuLock;
    private WifiManager.WifiLock wifiLock;
    private long cpuLockRenewAt;
    private synchronized void holdConnectionResources(int attempt) {
        if (attempt != generation) return;
        if (cpuLock == null) { cpuLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DSHRemote:Tunnel"); cpuLock.setReferenceCounted(false); }
        long now = SystemClock.elapsedRealtime();
        if (!cpuLock.isHeld() || now >= cpuLockRenewAt) { cpuLock.acquire(10 * 60 * 1000L); cpuLockRenewAt = now + 9 * 60 * 1000L; }
        if (wifiLock == null) { WifiManager manager = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE); if (manager != null) { wifiLock = manager.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "DSHRemote:TunnelWifi"); wifiLock.setReferenceCounted(false); } }
        if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
    }
    private synchronized void releaseConnectionResources() {
        if (cpuLock != null && cpuLock.isHeld()) cpuLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        cpuLockRenewAt = 0;
    }
    private static final int MAX_RECONNECT_ATTEMPTS = 5;
    private static final long INITIAL_RECONNECT_DELAY_MS = 1000;
    private static final long MAX_RECONNECT_DELAY_MS = 16000;
    private volatile int localPort;
    private volatile String connectionTarget;
    public String connectionTarget() { return connectionTarget; }
    private volatile String status = "Disconnected";
    private ConnectionStore credentials;
    private boolean rememberOnConnect;
    private volatile String credentialNotice;

    String credentialNotice() { return credentialNotice; }
    synchronized boolean isIdle() { return status.startsWith("Disconnected"); }
    public final class LocalBinder extends Binder { public TunnelService service() { return TunnelService.this; } }

    @Override public void onCreate() {
        super.onCreate();
        credentials = new ConnectionStore(this);
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL, "SSH tunnel", NotificationManager.IMPORTANCE_LOW));
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) { disconnect(); return START_NOT_STICKY; }
        if (status.startsWith("Disconnected")) { stopSelf(startId); return START_NOT_STICKY; }
        startForeground(1, notification("SSH tunnel active"));
        return START_NOT_STICKY;
    }
    private Notification notification(String text) {
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent content = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Intent stop = new Intent(this, TunnelService.class).setAction(STOP);
        PendingIntent action = PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("DSH 后台连接").setContentText(text).setContentIntent(content)
            .setOngoing(true).addAction(new Notification.Action.Builder(null, "Disconnect", action).build()).build();
    }
    @Override public IBinder onBind(Intent intent) { return binder; }
    public synchronized void setListener(Listener value) { listener = value; if (value != null) value.onStatus(status, localPort); }

    synchronized void forgetCredentials() {
        rememberOnConnect = false;
        credentialNotice = credentials.forget() ? null : "无法移除已保存的连接凭据，请重试。";
    }

    private void saveCredentials(ConnectionStore.Profile profile) {
        try {
            if (credentials.save(profile)) return;
        } catch (Exception ignored) {
            // Storage failures are reported without including the endpoint or password.
        }
        credentials.suspendAutoReconnect();
        credentialNotice = "连接已建立，但无法保存凭据，自动重连未启用。";
    }

    private void publish(String text, int port) {
        status = text; localPort = port;
        final int publishedGeneration = generation;
        main.post(() -> {
            if (publishedGeneration != generation) return;
            Listener l = listener;
            if (l != null) l.onStatus(text, port);
            if (!status.startsWith("Disconnected"))
                getSystemService(NotificationManager.class).notify(1, notification(status));
        });
    }
    synchronized void connect(ConnectionStore.Profile profile, boolean automatic, boolean remember) {
        if (session != null || !isIdle()) return;
        credentialNotice = null;
        if (automatic && !credentials.autoReconnectEnabled()) {
            stopSelf();
            return;
        }
        if (!automatic && !credentials.suspendAutoReconnect()) {
            credentialNotice = "无法更新自动重连设置，请重试。";
            publish("Disconnected", 0);
            stopSelf();
            return;
        }
        rememberOnConnect = !automatic && remember;
        connectionTarget = profile.target();
        final int attempt = ++generation;
        try {
            startForeground(1, notification("正在连接，后台连接保护已启用"));
            holdConnectionResources(attempt);
        } catch (RuntimeException ignored) {
            releaseConnectionResources();
            publish("Disconnected: background connection protection unavailable.", 0);
            stopForeground(true); stopSelf(); return;
        }
        publish("Connecting…", 0);
        worker = new Thread(() -> {
            boolean established = false;
            int retries = 0;
            String failure = "Disconnected";
            while (attempt == generation) {
                Session candidate = null;
                AtomicBoolean hostKeyRejected = new AtomicBoolean(false);
                try {
                    holdConnectionResources(attempt);
                    JSch ssh = new JSch();
                    ssh.setHostKeyRepository(new PinnedKeys(profile.host(), profile.sshPort(), attempt,
                            automatic || established, hostKeyRejected));
                    candidate = ssh.getSession(profile.user(), profile.host(), profile.sshPort());
                    candidate.setConfig("StrictHostKeyChecking", "yes");
                    candidate.setPassword(profile.password());
                    candidate.setServerAliveInterval(15000);
                    candidate.setServerAliveCountMax(3);
                    synchronized (this) {
                        if (attempt != generation) return;
                        session = candidate;
                    }
                    candidate.connect(30000);
                    int port;
                    try {
                        port = candidate.setPortForwardingL("127.0.0.1", profile.remotePort(), "127.0.0.1", profile.remotePort());
                    } catch (JSchException e) {
                        failure = "Disconnected: local forwarding failed; the console port may be in use.";
                        throw e;
                    }
                    synchronized (this) {
                        if (attempt != generation) return;
                        if (rememberOnConnect) {
                            rememberOnConnect = false;
                            saveCredentials(profile);
                        }
                        established = true;
                        failure = "Disconnected";
                        publish("Connected", port);
                    }
                    long connectedAt = SystemClock.elapsedRealtime();
                    while (attempt == generation && candidate.isConnected()) {
                        holdConnectionResources(attempt);
                        Thread.sleep(2000);
                        if (SystemClock.elapsedRealtime() - connectedAt >= 60000) retries = 0;
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                } catch (Exception ignored) {
                    // SSH exceptions can contain sensitive endpoint information; do not log them.
                } finally {
                    if (candidate != null) candidate.disconnect();
                    synchronized (this) {
                        if (attempt == generation) session = null;
                    }
                }
                synchronized (this) {
                    if (attempt != generation) return;
                    if (hostKeyRejected.get()) {
                        failure = "Disconnected: host key verification failed.";
                        break;
                    }
                    if (!established || retries >= MAX_RECONNECT_ATTEMPTS) break;
                    retries++;
                    publish("Reconnecting (" + retries + "/" + MAX_RECONNECT_ATTEMPTS + ")…", 0);
                }
                try {
                    Thread.sleep(Math.min(MAX_RECONNECT_DELAY_MS, INITIAL_RECONNECT_DELAY_MS << (retries - 1)));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            synchronized (this) {
                if (attempt == generation) {
                    worker = null;
                    releaseConnectionResources();
                    publish(established && retries >= MAX_RECONNECT_ATTEMPTS && failure.equals("Disconnected")
                        ? "Disconnected: reconnect attempts exhausted." : failure, 0);
                    main.post(() -> { if (attempt == generation) { stopForeground(true); stopSelf(); } });
                }
            }
        }, "ssh-tunnel");
        worker.start();
    }
    public synchronized void disconnect() {
        credentialNotice = credentials.suspendAutoReconnect() ? null : "连接已断开，但无法关闭自动重连，请重试。";
        closeTunnel();
    }

    private synchronized void closeTunnel() {
        rememberOnConnect = false;
        ++generation;
        Thread oldWorker = worker; worker = null;
        if (oldWorker != null) oldWorker.interrupt();
        Session old = session; session = null;
        if (old != null) new Thread(old::disconnect, "ssh-close").start();
        releaseConnectionResources();
        publish("Disconnected", 0);
        stopForeground(true); stopSelf();
    }
    @Override public void onDestroy() { closeTunnel(); super.onDestroy(); }

    private final class PinnedKeys implements HostKeyRepository {
        private final String endpoint, prefKey;
        private final int attempt;
        private final boolean requirePin;
        private final AtomicBoolean rejected;
        PinnedKeys(String host, int port, int attempt, boolean requirePin, AtomicBoolean rejected) throws Exception {
            endpoint = host + ":" + port; this.attempt = attempt; this.requirePin = requirePin; this.rejected = rejected;
            prefKey = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(endpoint.getBytes("UTF-8")), Base64.NO_WRAP);
        }
        @Override public int check(String host, byte[] key) {
            try {
                String fingerprint = "SHA256:" + Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(key), Base64.NO_WRAP | Base64.NO_PADDING);
                String algorithm = new HostKey(host, key).getType();
                android.content.SharedPreferences prefs = getSharedPreferences("host_keys", MODE_PRIVATE);
                String stored = prefs.getString(prefKey, null);
                if (stored != null) {
                    if (stored.equals(algorithm + " " + fingerprint)) return OK;
                    rejected.set(true);
                    return CHANGED;
                }
                if (requirePin) {
                    rejected.set(true);
                    return NOT_INCLUDED;
                }
                CountDownLatch latch = new CountDownLatch(1);
                AtomicBoolean accepted = new AtomicBoolean(false);
                main.post(() -> {
                    Listener l = listener;
                    if (l == null || attempt != generation) { latch.countDown(); return; }
                    l.onHostKey(endpoint, algorithm, fingerprint, answer -> { accepted.set(answer); latch.countDown(); });
                });
                boolean answered = latch.await(60, TimeUnit.SECONDS);
                synchronized (TunnelService.this) {
                    if (answered && accepted.get() && attempt == generation &&
                        prefs.edit().putString(prefKey, algorithm + " " + fingerprint).commit()) return OK;
                    rejected.set(true);
                    return NOT_INCLUDED;
                }
            } catch (Exception ignored) { rejected.set(true); return NOT_INCLUDED; }
        }
        @Override public void add(HostKey key, UserInfo ui) { }
        @Override public void remove(String host, String type) { }
        @Override public void remove(String host, String type, byte[] key) { }
        @Override public String getKnownHostsRepositoryID() { return "Pinned host keys"; }
        @Override public HostKey[] getHostKey() { return new HostKey[0]; }
        @Override public HostKey[] getHostKey(String host, String type) { return new HostKey[0]; }
    }
}

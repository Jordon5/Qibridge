package com.dsh.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** One opted-in SSH profile. The whole profile is encrypted with an app-private Keystore key. */
final class ConnectionStore {
    private static final String PROFILE = "encrypted_profile";
    private static final String AUTO_RECONNECT = "auto_reconnect";
    private static final String KEY_ALIAS = "qibridge.ssh.profile.v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int IV_LENGTH = 12;
    private static final int TAG_BITS = 128;

    record Profile(String host, int sshPort, String user, String password, int remotePort) {
        String target() { return host + "\n" + sshPort + "\n" + user + "\n" + remotePort; }

        @Override public String toString() { return "SSH profile (redacted)"; }
    }

    private final SharedPreferences prefs;

    ConnectionStore(Context context) {
        prefs = context.getSharedPreferences("ssh_profile", Context.MODE_PRIVATE);
    }

    boolean autoReconnectEnabled() { return prefs.getBoolean(AUTO_RECONNECT, false); }
    boolean hasProfile() { return prefs.contains(PROFILE); }

    boolean suspendAutoReconnect() {
        return prefs.edit().remove(AUTO_RECONNECT).commit();
    }

    boolean forget() {
        return prefs.edit().clear().commit();
    }

    Profile read() throws GeneralSecurityException, IOException, JSONException {
        String value = prefs.getString(PROFILE, null);
        if (value == null) return null;
        byte[] encrypted = Base64.decode(value, Base64.NO_WRAP);
        if (encrypted.length <= IV_LENGTH + TAG_BITS / Byte.SIZE) {
            throw new GeneralSecurityException("Invalid SSH profile");
        }
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(TAG_BITS, encrypted, 0, IV_LENGTH));
        byte[] plaintext = cipher.doFinal(encrypted, IV_LENGTH, encrypted.length - IV_LENGTH);
        try {
            JSONObject data = new JSONObject(new String(plaintext, StandardCharsets.UTF_8));
            return new Profile(data.getString("host"), data.getInt("sshPort"), data.getString("user"),
                    data.getString("password"), data.getInt("remotePort"));
        } finally {
            Arrays.fill(plaintext, (byte) 0);
        }
    }

    boolean save(Profile profile) throws GeneralSecurityException, IOException, JSONException {
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        byte[] iv = cipher.getIV();
        if (iv.length != IV_LENGTH) throw new GeneralSecurityException("Invalid IV length");
        JSONObject data = new JSONObject().put("host", profile.host()).put("sshPort", profile.sshPort())
                .put("user", profile.user()).put("password", profile.password()).put("remotePort", profile.remotePort());
        byte[] plaintext = data.toString().getBytes(StandardCharsets.UTF_8);
        byte[] ciphertext;
        try {
            ciphertext = cipher.doFinal(plaintext);
        } finally {
            Arrays.fill(plaintext, (byte) 0);
        }
        byte[] encrypted = Arrays.copyOf(iv, iv.length + ciphertext.length);
        System.arraycopy(ciphertext, 0, encrypted, iv.length, ciphertext.length);
        return prefs.edit().putString(PROFILE, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .putBoolean(AUTO_RECONNECT, true).commit();
    }

    private static SecretKey key(boolean create) throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.getKey(KEY_ALIAS, null) instanceof SecretKey key) return key;
        if (!create) throw new GeneralSecurityException("SSH profile key unavailable");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }
}

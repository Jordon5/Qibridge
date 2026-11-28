# Qibridge for Android

The app bundles the console pages in the APK. After SSH login, select DSH or pi to open the conversation workspace. Data requests use the SSH tunnel to reach the console service on the remote computer.

## Build

Use JDK 17, Gradle 8.9, Android SDK Platform 35 and its build tools. The app supports Android 8.0 (API 26) and later.

From the repository root, install dependencies with `npm ci --ignore-scripts` and run `npm run build:web`. Open `android-app` in Android Studio, or configure the SDK with `ANDROID_HOME` or `android-app/local.properties` and run the following from `android-app`.

```sh
gradle :app:assembleDebug :app:lintDebug
```

The APK is written to `app/build/outputs/apk/debug/app-debug.apk`. An in-place upgrade requires the original signing key. Keep signing keys and machine-local SDK paths outside version control.

## Connect

1. Run the console on the remote computer using the [project setup instructions](../README.md). The console port defaults to `8787`. The phone needs network access to the SSH server, and SSH must allow TCP forwarding.
2. Enter the SSH hostname, port, username and password, plus the console port. Verify the server host-key fingerprint through a trusted channel before accepting it on first use. The app pins that key for the host and port.
3. Select a session engine after the tunnel connects. Use the conversation sidebar to return to connection settings. The service retries an established connection up to five times, preserving the current conversation and draft on same-target recovery. Use the in-app or notification action to disconnect.

The SSH password stays in memory during the connection. The app clears the password field when connecting and requires it again after process termination. The forwarded port binds to `127.0.0.1` on the phone. Use a trusted device because other local processes can reach the active port. On Android 13 and later, enable notifications to see tunnel status and the disconnect action.

[中文使用说明](使用说明.md)

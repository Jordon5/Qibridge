package com.dsh.remote;

import java.util.regex.Pattern;

/** Routes served by the packaged WebView, and API routes owned by the SSH peer. */
final class ConsoleRoute {
    private static final Pattern INSTANCE = Pattern.compile(
            "^/dsh/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=/)");

    record Asset(String file, String mime, boolean document) {}
    private record Path(String tail, boolean scoped) {}

    private static Path parse(String path) {
        if (path == null) return new Path("", false);
        var match = INSTANCE.matcher(path);
        return match.find() ? new Path(path.substring(match.end()), true) : new Path(path, false);
    }

    static boolean isApi(String path) { return parse(path).tail().startsWith("/api/"); }
    static boolean isInstance(String path) { return parse(path).scoped(); }

    static boolean isDocumentPath(String path) {
        if (path == null || !path.startsWith("/")) return false;
        Asset route = asset(path);
        return route != null && route.document();
    }

    static Asset asset(String path) {
        var route = parse(path);
        return switch (route.tail()) {
            case "", "/", "/index.html" -> new Asset("index.html", "text/html", true);
            case "/style.css" -> new Asset("style.css", "text/css", false);
            case "/app.js" -> new Asset("app.js", "text/javascript", false);
            case "/gsap.min.js" -> new Asset("gsap.min.js", "text/javascript", false);
            default -> route.scoped() ? null : switch (route.tail()) {
                case "/instances/" -> new Asset("instances.html", "text/html", true);
                case "/instances/manager.css" -> new Asset("instances.css", "text/css", false);
                case "/instances/manager.js" -> new Asset("instances.js", "text/javascript", false);
                default -> null;
            };
        };
    }
}

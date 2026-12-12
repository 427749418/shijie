package com.study.shijie;

import java.net.URI;
import java.net.URLDecoder;

/** A closed vocabulary. The app never accepts paths, media URLs or JavaScript here. */
final class AudioRequest {
    final String action;
    final String text;
    final float rate;

    private AudioRequest(String action, String text, float rate) {
        this.action = action;
        this.text = text;
        this.rate = rate;
    }

    static AudioRequest parse(String target) {
        if (target == null || target.length() > 32768) return null;
        try {
            URI uri = new URI(target);
            if (!"shijie".equals(uri.getScheme()) || uri.getRawFragment() != null ||
                    !("".equals(uri.getRawPath()) || "/".equals(uri.getRawPath()))) return null;
            String query = uri.getRawQuery();
            if (query == null) return null;
            if ("audio".equals(uri.getRawAuthority()) &&
                    query.matches("action=(stop|record|finish|play|clear|settings)")) {
                return new AudioRequest(query.substring(7), "", 1f);
            }
            if (!"speak".equals(uri.getRawAuthority())) return null;
            String text = null, speed = null;
            for (String p : query.split("&", -1)) {
                if (p.startsWith("text=") && text == null) {
                    String decoded = URLDecoder.decode(p.substring(5), "UTF-8");
                    if (decoded.length() > 3500 || decoded.indexOf('\uFFFD') >= 0 ||
                            decoded.matches("(?s).*[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F].*")) return null;
                    text = decoded.trim();
                } else if (p.startsWith("rate=") && speed == null) speed = p.substring(5);
                else return null;
            }
            if (text == null || text.isEmpty() || speed == null ||
                    !speed.matches("[0-2](?:\\.[0-9]{1,4})?")) return null;
            float rate = Float.parseFloat(speed);
            if (rate < 0.5f || rate > 2.0f) return null;
            return new AudioRequest("speak", text, rate);
        } catch (Exception invalid) { return null; }
    }
}

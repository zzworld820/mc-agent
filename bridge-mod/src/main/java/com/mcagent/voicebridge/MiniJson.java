package com.mcagent.voicebridge;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 极简零依赖 JSON 工具：只处理 /ws/voice 协议所需的扁平信令与坐标字段。
 */
final class MiniJson {
    private MiniJson() {}

    static String quote(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder(s.length() + 2);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        sb.append('"');
        return sb.toString();
    }

    static String getString(String json, String key) {
        if (json == null || key == null) return null;
        // 线性扫描避免 OpenJDK 正则 (?:\\.|[^"\\])* 在长字符串上触发 StackOverflowError
        String needle = "\"" + key + "\"";
        int idx = 0;
        int n = json.length();
        while ((idx = json.indexOf(needle, idx)) >= 0) {
            int p = idx + needle.length();
            while (p < n && Character.isWhitespace(json.charAt(p))) p++;
            if (p < n && json.charAt(p) == ':') {
                p++;
                while (p < n && Character.isWhitespace(json.charAt(p))) p++;
                if (p < n && json.charAt(p) == '"') {
                    int start = p + 1;
                    int i = start;
                    boolean esc = false;
                    while (i < n) {
                        char c = json.charAt(i);
                        if (esc) esc = false;
                        else if (c == '\\') esc = true;
                        else if (c == '"') return unescape(json.substring(start, i));
                        i++;
                    }
                    return null;
                }
            }
            idx += needle.length();
        }
        return null;
    }

    static Double getNumber(String json, String key) {
        if (json == null || key == null) return null;
        Pattern p = Pattern.compile("\"" + Pattern.quote(key) + "\"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)");
        Matcher m = p.matcher(json);
        if (!m.find()) return null;
        try {
            return Double.parseDouble(m.group(1));
        } catch (NumberFormatException e) {
            return null;
        }
    }

    static String getObject(String json, String key) {
        if (json == null || key == null) return null;
        Pattern p = Pattern.compile("\"" + Pattern.quote(key) + "\"\\s*:\\s*\\{");
        Matcher m = p.matcher(json);
        if (!m.find()) return null;
        int start = m.end() - 1;
        int depth = 0;
        boolean inStr = false;
        boolean esc = false;
        for (int i = start; i < json.length(); i++) {
            char c = json.charAt(i);
            if (inStr) {
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') inStr = false;
            } else {
                if (c == '"') inStr = true;
                else if (c == '{') depth++;
                else if (c == '}') {
                    depth--;
                    if (depth == 0) return json.substring(start, i + 1);
                }
            }
        }
        return null;
    }

    private static String unescape(String raw) {
        StringBuilder sb = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c == '\\' && i + 1 < raw.length()) {
                char n = raw.charAt(++i);
                switch (n) {
                    case '"' -> sb.append('"');
                    case '\\' -> sb.append('\\');
                    case 'n' -> sb.append('\n');
                    case 'r' -> sb.append('\r');
                    case 't' -> sb.append('\t');
                    case 'u' -> {
                        if (i + 4 < raw.length()) {
                            String hex = raw.substring(i + 1, i + 5);
                            try {
                                sb.append((char) Integer.parseInt(hex, 16));
                                i += 4;
                            } catch (NumberFormatException e) {
                                sb.append(n);
                            }
                        }
                    }
                    default -> sb.append(n);
                }
            } else {
                sb.append(c);
            }
        }
        return sb.toString();
    }
}

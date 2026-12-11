package dev.mcpfabric.handlers.support;

import java.util.ArrayList;
import java.util.List;

/**
 * Splits a chat line into pieces the server accepts. Minecraft rejects a chat packet over 256
 * characters by dropping the connection ("Failed to encode packet"), which in a LAN world also
 * closes the world for everyone, so long messages are cut at spaces into several lines.
 */
public final class ChatSplit {
	/** The vanilla limit for one chat message, in UTF-16 chars (what the encoder counts). */
	public static final int MAX = 256;

	private ChatSplit() {}

	/** At most {@code maxParts} pieces of at most {@link #MAX} chars; the rest is cut with "...". */
	public static List<String> split(String message, int maxParts) {
		List<String> parts = new ArrayList<>();
		String rest = message.strip();
		while (!rest.isEmpty()) {
			if (parts.size() == maxParts - 1 && rest.length() > MAX) {
				parts.add(cut(rest, MAX - 3).strip() + "...");
				break;
			}
			if (rest.length() <= MAX) {
				parts.add(rest);
				break;
			}
			String head = cut(rest, MAX);
			int space = head.lastIndexOf(' ');
			if (space > MAX / 2) head = head.substring(0, space);
			parts.add(head.strip());
			rest = rest.substring(head.length()).strip();
		}
		return parts;
	}

	/** The first {@code n} chars, never ending in the middle of a surrogate pair (emoji). */
	static String cut(String s, int n) {
		if (s.length() <= n) return s;
		if (Character.isHighSurrogate(s.charAt(n - 1))) n--;
		return s.substring(0, n);
	}
}

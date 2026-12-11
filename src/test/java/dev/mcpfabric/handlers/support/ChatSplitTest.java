package dev.mcpfabric.handlers.support;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ChatSplitTest {
	@Test
	void shortMessagesStayWhole() {
		assertEquals(List.of("hello there"), ChatSplit.split("  hello there ", 4));
	}

	@Test
	void longMessagesAreCutAtSpacesUnderTheLimit() {
		String word = "kelime ";
		String msg = word.repeat(100).strip(); // 699 chars
		List<String> parts = ChatSplit.split(msg, 4);
		assertEquals(3, parts.size());
		for (String p : parts) {
			assertTrue(p.length() <= ChatSplit.MAX, p.length() + " chars");
			assertTrue(p.startsWith("kelime") && p.endsWith("kelime"), p);
		}
		assertEquals(msg, String.join(" ", parts));
	}

	@Test
	void tooManyPartsEndWithAnEllipsis() {
		List<String> parts = ChatSplit.split("x".repeat(2000), 2);
		assertEquals(2, parts.size());
		assertTrue(parts.get(1).endsWith("..."));
		assertTrue(parts.get(1).length() <= ChatSplit.MAX);
	}

	@Test
	void neverSplitsAnEmojiInHalf() {
		String msg = "a".repeat(255) + "😀" + "b";
		List<String> parts = ChatSplit.split(msg, 4);
		assertEquals("a".repeat(255), parts.get(0));
		assertTrue(parts.get(1).startsWith("😀"));
	}
}

package dev.mcpfabric.lang;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.regex.MatchResult;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

/** Every translation has the keys of en_us.json, each with the same placeholders. */
class TranslationsTest {
	private static final List<String> TRANSLATIONS = List.of("tr_tr");
	private static final Pattern PLACEHOLDER = Pattern.compile("%(?:\\d+\\$)?s");

	private static JsonObject lang(String code) throws IOException {
		try (InputStream in = TranslationsTest.class.getResourceAsStream("/assets/mcpfabric/lang/" + code + ".json")) {
			assertNotNull(in, code);
			return JsonParser.parseReader(new InputStreamReader(in, StandardCharsets.UTF_8)).getAsJsonObject();
		}
	}

	private static List<String> placeholders(JsonObject lang, String key) {
		return PLACEHOLDER.matcher(lang.get(key).getAsString()).results().map(MatchResult::group).sorted().toList();
	}

	@Test
	void translationsMatchEnglish() throws IOException {
		JsonObject english = lang("en_us");
		for (String code : TRANSLATIONS) {
			JsonObject translated = lang(code);
			assertEquals(english.keySet(), translated.keySet(), code);
			for (String key : english.keySet()) {
				assertEquals(placeholders(english, key), placeholders(translated, key), code + " " + key);
			}
		}
	}
}

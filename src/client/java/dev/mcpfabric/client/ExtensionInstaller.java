package dev.mcpfabric.client;

import dev.mcpfabric.McpFabric;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.Locale;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.ConfirmScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.network.chat.Component;

/**
 * MCP Companion ships its Claude Desktop extension inside the jar. On the first title screen it asks
 * once whether to install it; yes writes the bundled {@code .mcpb} next to the config and shows it in
 * the file manager, to drag onto Claude Desktop (Windows has no file association for {@code .mcpb}).
 * Nothing is downloaded. {@code /mcpfabric extension} asks again.
 */
public final class ExtensionInstaller {
	private ExtensionInstaller() {}

	static final String RESOURCE = "/mcpcompanion/mcp-companion.mcpb";
	static final String DOWNLOAD_URL = "https://claude.ai/download";
	private static boolean askedThisRun;
	private static boolean askNow;

	/** Whether the jar carries an extension to install (a build without the bundle never asks). */
	public static boolean bundled() {
		return ExtensionInstaller.class.getResource(RESOURCE) != null;
	}

	/** Shows the question on the next title screen, even if it was answered before. */
	public static void askAgain() {
		askNow = true;
	}

	public static void onClientTick(Minecraft mc) {
		if (askedThisRun && !askNow) return;
		Screen screen = screen(mc);
		if (!askNow && !(screen instanceof TitleScreen)) return;
		if (!askNow && (answered() || !bundled())) {
			askedThisRun = true;
			return;
		}
		askedThisRun = true;
		askNow = false;
		if (!bundled()) {
			setScreen(mc, notice(screen, Component.translatable("mcpcompanion.extension.missing")));
			return;
		}
		setScreen(mc, new ConfirmScreen(yes -> {
			remember(yes ? "installed" : "declined");
			if (!yes) {
				setScreen(mc, screen);
				return;
			}
			boolean opened = install();
			setScreen(mc, new ConfirmScreen(download -> {
				if (download) open(DOWNLOAD_URL);
				setScreen(mc, screen);
			},
					Component.translatable(opened ? "mcpcompanion.extension.opened.title" : "mcpcompanion.extension.failed.title"),
					Component.translatable(opened ? "mcpcompanion.extension.opened" : "mcpcompanion.extension.failed", file().toString()),
					Component.translatable("mcpcompanion.extension.get_claude"),
					Component.translatable("mcpcompanion.extension.done")));
		},
				Component.translatable("mcpcompanion.extension.title"),
				Component.translatable("mcpcompanion.extension.question"),
				Component.translatable("mcpcompanion.extension.install"),
				Component.translatable("mcpcompanion.extension.not_now")));
	}

	private static Screen notice(Screen back, Component message) {
		Minecraft mc = Minecraft.getInstance();
		return new ConfirmScreen(ok -> setScreen(mc, back), Component.translatable("mcpcompanion.extension.title"), message,
				Component.translatable("mcpcompanion.extension.done"), Component.translatable("mcpcompanion.extension.done"));
	}

	/** Writes the bundled extension next to the config and shows it in the file manager. */
	static boolean install() {
		Path target = file();
		try (InputStream in = ExtensionInstaller.class.getResourceAsStream(RESOURCE)) {
			if (in == null) return false;
			Files.createDirectories(target.getParent());
			Files.copy(in, target, StandardCopyOption.REPLACE_EXISTING);
		} catch (IOException e) {
			McpFabric.LOGGER.warn("[mcpcompanion] could not write the Claude extension", e);
			return false;
		}
		return reveal(target);
	}

	/** Shows the file selected in the system's file manager. */
	static boolean reveal(Path file) {
		String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
		List<String> cmd = os.contains("win") ? List.of("explorer.exe", "/select," + file)
				: os.contains("mac") ? List.of("open", "-R", file.toString())
				: List.of("xdg-open", file.getParent().toString());
		try {
			new ProcessBuilder(cmd).redirectErrorStream(true).start();
			return true;
		} catch (IOException e) {
			McpFabric.LOGGER.warn("[mcpcompanion] could not show {}", file, e);
			return false;
		}
	}

	static Path file() {
		return McpFabric.platform().configDir().resolve("mcp-companion").resolve("mcp-companion.mcpb");
	}

	/** Opens a file or a link with whatever the system uses for it. */
	static boolean open(String what) {
		String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
		List<String> cmd = os.contains("win") ? List.of("rundll32", "url.dll,FileProtocolHandler", what)
				: os.contains("mac") ? List.of("open", what)
				: List.of("xdg-open", what);
		try {
			new ProcessBuilder(cmd).redirectErrorStream(true).start();
			return true;
		} catch (IOException e) {
			McpFabric.LOGGER.warn("[mcpcompanion] could not open {}", what, e);
			return false;
		}
	}

	private static Path stateFile() {
		return McpFabric.platform().configDir().resolve("mcp-companion").resolve("extension-prompt.txt");
	}

	private static boolean answered() {
		return Files.exists(stateFile());
	}

	private static void remember(String answer) {
		try {
			Files.createDirectories(stateFile().getParent());
			Files.writeString(stateFile(), answer + "\n", StandardCharsets.UTF_8);
		} catch (IOException e) {
			McpFabric.LOGGER.warn("[mcpcompanion] could not save the extension answer", e);
		}
	}

	private static Screen screen(Minecraft mc) {
		//? if <26.2 {
		return mc.screen;
		//?} else
		/*return mc.gui.screen();*/
	}

	private static void setScreen(Minecraft mc, Screen screen) {
		//? if <26.2 {
		mc.setScreen(screen);
		//?} else
		/*mc.gui.setScreen(screen);*/
	}
}

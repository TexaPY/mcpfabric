package dev.mcpfabric.client;

import com.google.gson.JsonObject;
import com.mojang.blaze3d.platform.InputConstants;
import dev.mcpfabric.McpFabric;
import dev.mcpfabric.handlers.support.Approvals;
import dev.mcpfabric.handlers.support.Takeover;
import net.minecraft.ChatFormatting;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.ChatComponent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.MutableComponent;

/**
 * The player's side of {@link Takeover}: one key (K by default, rebindable under Controls) and
 * {@code /mcpfabric stop|resume|status} pause and resume the AI. Pausing releases every key the
 * bot holds, stops navigation and mining, and fences supervised grants; while paused, actions over
 * the bridge are refused. The action bar says when the AI takes control after a quiet spell, so the
 * player always knows who is moving.
 */
public final class AiControl {
	/** After this long without an action, the next one shows the "AI has control" hint again. */
	private static final long IDLE_MILLIS = 15_000;

	public static final KeyMapping TOGGLE_KEY = key("key.mcpfabric.toggle_ai", InputConstants.KEY_K);
	/** Answer the oldest request waiting for approval (requireApproval). */
	public static final KeyMapping APPROVE_KEY = key("key.mcpfabric.approve", InputConstants.KEY_Y);
	public static final KeyMapping DENY_KEY = key("key.mcpfabric.deny", InputConstants.KEY_N);

	private static KeyMapping key(String name, int code) {
		//? if <1.21.9 {
		return new KeyMapping(name, InputConstants.Type.KEYSYM, code, "key.categories.misc");
		//?} else if <26.3 {
		/*return new KeyMapping(name, InputConstants.Type.KEYSYM, code, KeyMapping.Category.MISC);*/
		//?} else
		/*return new KeyMapping(name, InputConstants.Type.KEYBOARD, code, KeyMapping.Category.MISC);*/
	}

	private static long hintedAction;

	private AiControl() {}

	/** End of every client tick: the toggle key, and the hint when the AI starts acting. */
	public static void onClientTick(Minecraft mc) {
		while (TOGGLE_KEY.consumeClick()) {
			if (Takeover.paused()) resume();
			else pause();
		}
		while (APPROVE_KEY.consumeClick()) answer(0, true);
		while (DENY_KEY.consumeClick()) answer(0, false);
		long last = Takeover.lastActionMillis();
		if (last != 0 && last != hintedAction && mc.player != null) {
			if (last - hintedAction > IDLE_MILLIS) {
				overlay(Component.translatable("mcpfabric.ai.has_control", keyName()));
			}
			hintedAction = last;
		}
	}

	public static void pause() {
		if (Takeover.paused()) {
			chat(Component.translatable("mcpfabric.ai.already_paused", keyName()));
			return;
		}
		Takeover.setPaused(true);
		Approvals.denyAll();
		BotController bot = BotController.get();
		bot.stopNavigation("paused by the player");
		bot.stopMining();
		bot.stopAllMovement();
		Minecraft mc = Minecraft.getInstance();
		mc.options.keyUse.setDown(false);
		if (mc.player != null && mc.player.isUsingItem()) mc.player.stopUsingItem();
		McpFabric.supervisor().stop();
		McpFabric.events().emit("ai_paused", new JsonObject());
		overlay(Component.translatable("mcpfabric.ai.paused.overlay"));
		chat(Component.translatable("mcpfabric.ai.paused", keyName()));
	}

	public static void resume() {
		if (!Takeover.paused()) {
			chat(Component.translatable("mcpfabric.ai.not_paused", keyName()));
			return;
		}
		Takeover.setPaused(false);
		McpFabric.events().emit("ai_resumed", new JsonObject());
		overlay(Component.translatable("mcpfabric.ai.resumed.overlay"));
		chat(Component.translatable("mcpfabric.ai.resumed", keyName()));
	}

	public static void status() {
		boolean server = Minecraft.getInstance().getSingleplayerServer() != null;
		Component state = Component.translatable(Takeover.paused() ? "mcpfabric.ai.state.paused" : "mcpfabric.ai.state.active");
		String bridge = McpFabric.config().host + ":" + McpFabric.bridgePort();
		chat(Component.translatable(server ? "mcpfabric.ai.status.integrated_server" : "mcpfabric.ai.status", state, bridge, keyName()));
	}

	/** A request waiting for the player (called on a bridge thread). */
	public static void showApproval(Approvals.Pending p) {
		Minecraft.getInstance().execute(() -> {
			chat(Component.translatable("mcpfabric.approval.request", p.id(),
					Component.literal(p.summary()).withStyle(ChatFormatting.WHITE),
					APPROVE_KEY.getTranslatedKeyMessage().copy().withStyle(ChatFormatting.GREEN),
					DENY_KEY.getTranslatedKeyMessage().copy().withStyle(ChatFormatting.RED),
					Approvals.TIMEOUT_SECONDS));
			overlay(Component.translatable("mcpfabric.approval.request.overlay",
					Component.literal(p.summary()).withStyle(ChatFormatting.YELLOW)));
		});
	}

	/** Approves or denies request {@code id}, or the oldest one with 0. */
	public static void answer(int id, boolean approve) {
		Approvals.Pending p = Approvals.answer(id, approve);
		if (p == null) {
			chat(id == 0 ? Component.translatable("mcpfabric.approval.none") : Component.translatable("mcpfabric.approval.unknown", id));
			return;
		}
		chat(Component.translatable(approve ? "mcpfabric.approval.approved" : "mcpfabric.approval.denied", p.id(), p.summary()));
	}

	/** A message from the AI to the local player only: chat (or the action bar), never sent to the server. */
	public static void showFromAi(String text, boolean actionBar) {
		Component message = Component.literal(text);
		if (actionBar) {
			overlay(Component.literal("[AI] ").withStyle(ChatFormatting.AQUA).append(message));
		} else {
			addChat(Component.literal("[AI] ").withStyle(ChatFormatting.AQUA).append(message));
		}
	}

	private static MutableComponent keyName() {
		return TOGGLE_KEY.getTranslatedKeyMessage().copy().withStyle(ChatFormatting.YELLOW);
	}

	/** A line for the player in chat, marked as from mcpfabric; never sent to the server. */
	public static void chat(Component text) {
		addChat(Component.literal("[mcpfabric] ").withStyle(ChatFormatting.GOLD).append(text));
	}

	/** A client-side line in chat; it is never sent to the server. */
	private static void addChat(Component line) {
		//? if <26.1 {
		chatComponent().addMessage(line);
		//?} else
		/*chatComponent().addClientSystemMessage(line);*/
	}

	private static ChatComponent chatComponent() {
		//? if <26.2 {
		return Minecraft.getInstance().gui.getChat();
		//?} else
		/*return Minecraft.getInstance().gui.hud.getChat();*/
	}

	private static void overlay(Component text) {
		//? if <26.2 {
		Minecraft.getInstance().gui.setOverlayMessage(text, false);
		//?} else
		/*Minecraft.getInstance().gui.hud.setOverlayMessage(text, false);*/
	}
}

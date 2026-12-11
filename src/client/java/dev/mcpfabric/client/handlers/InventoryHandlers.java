package dev.mcpfabric.client.handlers;

import com.google.gson.JsonObject;
import dev.mcpfabric.bridge.Json;
import dev.mcpfabric.bridge.RpcException;
import dev.mcpfabric.bridge.RpcRouter;
import dev.mcpfabric.handlers.support.Gates;
import dev.mcpfabric.client.ClientMc;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.world.item.ItemStack;
import net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket;
import net.minecraft.world.entity.player.Inventory;
//? if <26.1 {
import net.minecraft.world.inventory.ClickType;
//?}

/** Inventory manipulation: hotbar selection, dropping a slot, swapping two slots. */
public final class InventoryHandlers {
	private InventoryHandlers() {}

	public static void register(RpcRouter router) {
		router.register("inventory.selectHotbar", ctx -> ClientMc.call(() -> {
			Gates.playerControl();
			int slot = ctx.getInt("slot");
			if (slot < 0 || slot > 8) throw RpcException.badRequest("Hotbar slot must be 0-8.");
			LocalPlayer p = ClientMc.player();
			Inventory inv = p.getInventory();
			LocalPlayerHandlers.setSelectedSlot(inv, slot);
			p.connection.send(new ServerboundSetCarriedItemPacket(slot));
			JsonObject o = new JsonObject();
			o.addProperty("selectedSlot", LocalPlayerHandlers.selectedSlot(inv));
			return o;
		}));

		router.register("inventory.dropSlot", ctx -> ClientMc.call(() -> {
			Gates.playerControl();
			LocalPlayer p = ClientMc.player();
			MultiPlayerGameMode gm = ClientMc.gameMode();
			int menuSlot = toMenuSlot(ctx.getInt("slot"));
			boolean whole = ctx.optBool("wholeStack", true);
			containerClick(gm, p.inventoryMenu.containerId, menuSlot, whole ? 1 : 0, "throw", p);
			return Json.ok("dropped slot");
		}));

		router.register("inventory.swapSlots", ctx -> ClientMc.call(() -> {
			Gates.playerControl();
			LocalPlayer p = ClientMc.player();
			MultiPlayerGameMode gm = ClientMc.gameMode();
			int a = toMenuSlot(ctx.getInt("slotA"));
			int b = toMenuSlot(ctx.getInt("slotB"));
			int id = p.inventoryMenu.containerId;
			ItemStack beforeA = p.inventoryMenu.getSlot(a).getItem().copy();
			ItemStack beforeB = p.inventoryMenu.getSlot(b).getItem().copy();
			containerClick(gm, id, a, 0, "pickup", p);
			containerClick(gm, id, b, 0, "pickup", p);
			containerClick(gm, id, a, 0, "pickup", p);
			// A slot that refuses the item (an elytra in the leggings slot) leaves it in hand or in
			// place: put anything still carried back and say so instead of reporting a swap.
			if (!p.inventoryMenu.getCarried().isEmpty()) containerClick(gm, id, a, 0, "pickup", p);
			boolean moved = !ItemStack.matches(p.inventoryMenu.getSlot(a).getItem(), beforeA)
					|| !ItemStack.matches(p.inventoryMenu.getSlot(b).getItem(), beforeB);
			if (!moved && !(beforeA.isEmpty() && beforeB.isEmpty())) {
				throw RpcException.badRequest("nothing moved: slot " + ctx.getInt("slotB") + " does not take "
						+ (beforeA.isEmpty() ? "that item" : beforeA.getItem().toString())
						+ " (armor slots: 36 helmet, 37 chest, 38 legs, 39 boots; 40 offhand)");
			}
			return Json.ok("swapped");
		}));
	}

	/**
	 * Click a slot of the open menu. {@code mode} is a click type name: {@code pickup},
	 * {@code quick_move} (shift-click), {@code throw} or {@code swap}.
	 * {@code handleInventoryMouseClick(..., ClickType, ...)} became
	 * {@code handleContainerInput(..., ContainerInput, ...)} in 26.1 (same constant names).
	 */
	static void containerClick(MultiPlayerGameMode gm, int containerId, int slot, int button, String mode, LocalPlayer p) {
		String name = mode.toUpperCase(java.util.Locale.ROOT);
		//? if <26.1 {
		gm.handleInventoryMouseClick(containerId, slot, button, ClickType.valueOf(name), p);
		//?} else
		/*gm.handleContainerInput(containerId, slot, button, net.minecraft.world.inventory.ContainerInput.valueOf(name), p);*/
	}

	/**
	 * Map a player-inventory index to the slot index inside the player's {@code InventoryMenu}.
	 * Convention: 0-8 hotbar, 9-35 main, 36-39 armor (helmet..boots), 40 offhand.
	 */
	private static int toMenuSlot(int inv) throws RpcException {
		if (inv >= 0 && inv <= 8) return 36 + inv;       // hotbar -> menu 36-44
		if (inv >= 9 && inv <= 35) return inv;            // main -> menu 9-35
		if (inv >= 36 && inv <= 39) return 5 + (inv - 36); // armor -> menu 5-8 (helmet..boots)
		if (inv == 40) return 45;                         // offhand -> menu 45
		throw RpcException.badRequest("Inventory slot out of range (0-40): " + inv);
	}
}

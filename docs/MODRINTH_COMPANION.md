# Modrinth listing for MCP Companion

Slug: `mcp-companion` · License: MIT · Loader: Fabric · Game version: 26.4 · Environment: client and server
Categories: Utility, Game Mechanics · Required dependency: Fabric API
Source: https://github.com/TexaPY/mcpfabric · Issues: https://github.com/TexaPY/mcpfabric/issues

## Summary

An AI friend that plays Minecraft with you. Give Claude errands in the game chat: fetch, gather, mine, fish, build, guard you.

## Description

**MCP Companion** lets Claude play Minecraft next to you as a real player. You talk to it in the game
chat, and it goes off and does the job on its own: brings you wood, mines ores, fishes, builds a
little house, sorts your chests, or fights the mobs around you.

It is a fork of [MCP Fabric](https://modrinth.com/mod/mcpfabric) by dabinayo (MIT). All the original
tools are still here; this fork adds the companion, new jobs, Minecraft 26.4 and a Turkish translation.

### Install in two steps

1. Put this mod and [Fabric API](https://modrinth.com/mod/fabric-api) in the `mods` folder of the
   Minecraft that the bot plays, and start it.
2. Download `mcp-companion-<version>.mcpb` from the [GitHub releases](https://github.com/TexaPY/mcpfabric/releases/latest) (Modrinth does not take .mcpb files) and double-click it to add it to
   [Claude Desktop](https://claude.ai/download). Write your own Minecraft name and pick `tr` or `en`.

Then ask Claude to join your world (LAN or a server). The bot plays as its own Minecraft account, so
it needs its own copy of the game.

### Errands in the chat

Start a line with the bot's player name (or `@ai`). It only takes orders from you.

| Chat | What it does |
| --- | --- |
| `claude help` | lists what it understands |
| `claude come` / `follow` / `stop` | comes to you, follows you, stops |
| `claude go home` / `sleep` | walks home, sleeps in its bed |
| `claude give me 16 oak_log` | checks its bag, the chests, else gathers it, and brings it to you |
| `claude collect 32 stone` | gathers blocks, never digging near your home |
| `claude go mining` | mines and brings the ores back to the chests |
| `claude sort chests` / `store` | sorts the chests by kind, stores its loot |
| `claude smelt` | smelts raw iron, gold and copper |
| `claude make me armor` | crafts iron (or leather) armor for you; never spends diamonds |
| `claude fish` | walks to the shore and fishes |
| `claude light the base` | puts torches on dark spots so mobs do not spawn near home |
| `claude fence` / `animal pen` | fences in your home, builds a pen and lures animals in |
| `claude build a house` | builds a small wooden house on flat ground nearby |
| `claude find a village` | explores until it finds one and remembers it |
| `claude trade` | trades with villagers |
| `claude guard me` / `wait here` | fights the mobs near you, guards a spot |
| `claude status` / `where are you` / `inventory` | health, position, bag |

In Turkish: `claude yardım`, `claude bana 16 odun getir`, `claude balık tut`, `claude ev yap`…

When you die it collects your items and brings them back. In the extension's settings you can let it
guard you, keep a daily routine (farm, animals, chests) and go home to sleep at night.

### Safe by default

The bridge only listens on your own computer and needs a token. You can pause the AI at any time
with a key, and the mod's settings decide what it may do.

Claude is a product of Anthropic. This mod is a community project and is not made by Anthropic.

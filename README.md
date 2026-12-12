<div align="center">

<img src="docs/assets/mcp-companion-icon-512.png" alt="MCP Companion icon: a grass block with a speech bubble holding a heart" width="160" height="160">

# MCP Companion

**An AI friend that plays Minecraft with you.**
Talk to it in the game chat, and it goes off and does the job on its own.

[![Modrinth](https://img.shields.io/modrinth/dt/mcp-companion?logo=modrinth&label=Modrinth)](https://modrinth.com/mod/mcp-companion)
[![Release](https://img.shields.io/github/v/release/TexaPY/mcpfabric?label=release)](https://github.com/TexaPY/mcpfabric/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Minecraft](https://img.shields.io/static/v1?label=Minecraft&message=26.4&color=62B47A)](#install)
[![Loader](https://img.shields.io/static/v1?label=loader&message=Fabric&color=DBD0B4)](#install)

[Download](https://github.com/TexaPY/mcpfabric/releases/latest) ·
[Modrinth](https://modrinth.com/mod/mcp-companion) ·
[Chat commands](#chat-commands) ·
[Türkçe](#türkçe) ·
[Technical reference](docs/REFERENCE.md)

</div>

---

```
<Steve>  claude give me 16 oak_log
<Claude> Bringing 16 oak_log.
```

MCP Companion lets [Claude](https://claude.ai) join your world as a real player. Ask it for wood,
ores or fish, to build a little house, sort your chests, light up your base or keep the mobs away
from you, and it plans the work and does it by itself: it walks, digs, crafts, fights, eats and
sleeps like a player would.

It only takes orders from you, it never digs up your home, and you can pause it with one key.

## Install

You need [Claude Desktop](https://claude.ai/download), and Minecraft: Java Edition **26.4** with
[Fabric](https://fabricmc.net/use/installer/) on the computer the bot plays from.

1. Put [`mcpfabric-1.2.0+26.4.jar`](https://github.com/TexaPY/mcpfabric/releases/latest) and
   [Fabric API](https://modrinth.com/mod/fabric-api) in that Minecraft's `mods` folder, and start the game.
2. On the first title screen the mod asks whether to install the Claude extension: press
   **Install**. A folder opens with `mcp-companion.mcpb` in it: drag that file into the Claude Desktop
   window, press Install there and write **your own** Minecraft name.

<p align="center"><img src="docs/assets/companion-installer.png" alt="The first-launch screen of MCP Companion, after pressing Install" width="560"></p>

Then open your world to LAN (or join a server), and tell Claude in Claude Desktop:
*"join my world"*. In the game, write `claude help`.

> The bot plays as its own Minecraft account, so it needs its own copy of the game running next to
> yours, on your computer or another one. Missed the question? Type `/mcpfabric extension`. The
> extension is also on its own in the [releases](https://github.com/TexaPY/mcpfabric/releases/latest).

<p align="center"><img src="docs/assets/companion-house.png" alt="A small wooden house the bot built on its own, next to a fenced animal pen" width="560"><br>
<sub>A house and an animal pen the bot built on its own (<code>claude build a house</code>, <code>claude animal pen</code>).</sub></p>

## Chat commands

Start a line with the bot's player name (or `@ai`).

| Write | What it does |
| --- | --- |
| `claude help` | lists what it understands |
| `claude come` · `follow` · `stop` | comes to you, follows you, stops |
| `claude go home` · `sleep` | walks home, sleeps in its bed |
| `claude give me 16 oak_log` | takes it from its bag or the chests, or gathers it, and brings it to you |
| `claude collect 32 stone` | gathers blocks, never within 12 blocks of home |
| `claude go mining` | goes down a mine and brings the ores back to the chests |
| `claude sort chests` · `store` | sorts the chests by kind, puts its loot away |
| `claude smelt` | smelts raw iron, gold and copper into ingots |
| `claude make me armor` | crafts iron (or leather) armor for you; it never spends diamonds |
| `claude fish` | walks to the shore and fishes |
| `claude light the base` | puts torches on dark spots so mobs do not spawn near home |
| `claude fence` | fences in your home, with a gate |
| `claude animal pen` | builds a pen and lures animals in with wheat |
| `claude build a house` | builds a small wooden house on flat ground nearby |
| `claude find a village` | explores until it finds one, and remembers where |
| `claude trade` | trades with villagers |
| `claude guard me` · `wait here` | fights the mobs around you, or guards a spot |
| `claude status` · `where are you` · `inventory` | health and food, position, what it carries |
| `claude routine on` | every day: harvest the farm, feed the animals, tidy the chests |

When you die, it collects your items and brings them back to you.

## Settings

All of them are in Claude Desktop → Settings → Extensions → MCP Companion:

| Setting | |
| --- | --- |
| Your Minecraft name | whose chat commands it obeys; empty turns the chat companion off |
| Chat language | `en` or `tr` |
| Guard me | fight what comes near you, follow you, throw you food when you are low |
| Daily routine | tend the farm, the animals and the chests every day |
| Go home at night | when idle at night with nobody near, walk home and sleep |

Without the extension (Claude Code or another MCP client), the same settings are environment
variables: `MCPFABRIC_OWNER`, `MCPFABRIC_LANG`, `MCPFABRIC_BODYGUARD`, `MCPFABRIC_ROUTINE`,
`MCPFABRIC_IDLE_GUARD` and `MCPFABRIC_NIGHT_HOME`. See the [technical reference](docs/REFERENCE.md).

## Safe by default

- The mod only listens on your own computer (`127.0.0.1`) and needs a token.
- Press the pause key (rebindable, "Pause / resume the AI") to stop it at any moment.
- The mod's settings decide what it may do; risky actions can be set to wait for your approval.
- Gathering never breaks the blocks of a base it remembers, and it does not take orders from other
  players.

More in [SECURITY.md](SECURITY.md).

## Türkçe

MCP Companion, Claude'un dünyana gerçek bir oyuncu olarak katılmasını sağlar. Sohbete
`claude` ile başlayan bir şey yazarsın, o da gidip işi kendisi yapar:

`claude yardım` · `claude gel` · `claude bana 16 odun getir` · `claude 32 taş topla` ·
`claude madene git` · `claude sandıkları düzenle` · `claude erit` · `claude bana zırh yap` ·
`claude balık tut` · `claude meşale koy` · `claude çit çek` · `claude ağıl yap` · `claude ev yap` ·
`claude köy bul` · `claude takas` · `claude beni koru` · `claude burada bekle` · `claude nasılsın`

Kurulum: jar dosyasını ve Fabric API'yi `mods` klasörüne at, oyunu aç. İlk açılışta mod Claude
eklentisini kurmak isteyip istemediğini sorar: **Kur**'a bas, açılan klasördeki `mcp-companion.mcpb`
dosyasını Claude Desktop penceresine sürükle, Minecraft adını yaz ve dil olarak `tr` seç.

## Build from source

```sh
cd mcp-server && npm ci && npm test
npm run bundle                    # the Claude Desktop extension: mcp-server/dist-mcpb/
cd .. && ./gradlew :26.4:build    # the mod, with the extension inside: versions/26.4/build/libs/
```

The mod builds for Minecraft 1.21.1 to 26.4 on Fabric and NeoForge (26.4: Fabric only); the
companion lives in the MCP server (`mcp-server/src/agent/`). Everything else, every tool and every
setting is in the [technical reference](docs/REFERENCE.md).

## Credits and license

MCP Companion is a fork of [MCP Fabric](https://github.com/denfry/mcpfabric) by dabinayo: the
bridge, the tools and the agent runtime come from there, and all credit for them goes to its
authors. This fork adds the chat companion and its jobs, Minecraft 26.4 and the Turkish translation.

[MIT](LICENSE), with the original copyright notice kept. Claude is a product of Anthropic and
Minecraft a product of Mojang; this is a community project made by neither.

---
name: add-telegram-menus
description: Add Telegram menus — one message with buttons, pages, toggles and choices that updates in place, where chosen buttons start an agent turn. Use when an agent should offer something to browse or settings to flip instead of a one-off question.
---

# Add Telegram Menus

Gives agents one MCP tool on Telegram:

- `send_menu` — send one message with buttons that is edited in place, or replace an earlier menu's content in the same message.

## Why

NanoClaw's buttons today are a one-time question (`ask_user_question`, which holds the container open until the click) and link buttons on a display card (`send_card`). Neither can page, toggle, or keep working after the first tap.

A menu is described once by the agent and then run by the host:

- **Page turns, screen changes, toggles and choices** are resolved from the stored menu and the message is edited at once. No agent turn, no container wake.
- **A button marked `action`** hands the tap to the agent as an ordinary inbound message from the person who tapped, carrying the button's label, its action id and the menu's current state. The agent answers like it answers any message, usually by replacing the menu in place.

Menus are sent straight to the Bot API as HTML with an inline keyboard, the same way the Telegram channel sends its own connect-group prompt. The Chat SDK adapter cannot edit a message and keep its buttons, and has no folded quotes.

## Requirements

- The Telegram channel (`/add-telegram`).
- NanoClaw 2.4.0 or later, for `registerQuestionActionHandler`.

The bot token is read from the key the channel itself uses: `TELEGRAM_BOT_TOKEN`, or `TELEGRAM_BOT_TOKEN_<NAME>` for an instance listed in `TELEGRAM_INSTANCES`.

## Apply

### 1. Copy the skill's source and tests into both trees

The host validates, sends and answers taps; the container ships the tool. The menu model is one file installed on both sides, so the tool rejects a bad menu with the same rules the host enforces.

```nc:copy
menu.ts -> src/modules/telegram-menus/menu.ts
menu.test.ts -> src/modules/telegram-menus/menu.test.ts
store.ts -> src/modules/telegram-menus/store.ts
service.ts -> src/modules/telegram-menus/service.ts
service.test.ts -> src/modules/telegram-menus/service.test.ts
index.ts -> src/modules/telegram-menus/index.ts
index.test.ts -> src/modules/telegram-menus/index.test.ts
stored-tap.test.ts -> src/modules/telegram-menus/stored-tap.test.ts
menu.ts -> container/agent-runner/src/mcp-tools/telegram-menu-model.ts
telegram-menu.ts -> container/agent-runner/src/mcp-tools/telegram-menu.ts
telegram-menu.test.ts -> container/agent-runner/src/mcp-tools/telegram-menu.test.ts
telegram-menu.instructions.md -> container/agent-runner/src/mcp-tools/telegram-menu.instructions.md
```

`telegram-menu.instructions.md` needs no registration: the project-doc composer picks up `<name>.instructions.md` beside each tool module.

### 2. Register the host module

```nc:append to:src/modules/index.ts
import './telegram-menus/index.js';
```

### 3. Register the container tool

```nc:append to:container/agent-runner/src/mcp-tools/index.ts
import './telegram-menu.js';
```

Those two lines are the skill's whole reach into core. Each is guarded by a test that reads the barrel and fails if the line is gone.

### 4. Choose which bots may send menus (optional)

By default every Telegram bot on the install may send menus. To limit it, set `TELEGRAM_MENUS_INSTANCES` in `.env` to a comma list of instance names; `default` is the main bot:

```
TELEGRAM_MENUS_INSTANCES=default,trip
```

An agent on a bot that is left out gets a tool error saying menus are not switched on.

### 5. Build and restart

```bash
pnpm run build
```

Then restart the host. The agent-runner source is mounted into containers, so no image rebuild is needed; an agent gets the tool at its next container start.

## Verify

```bash
pnpm exec vitest run src/modules/telegram-menus/
cd container/agent-runner && bun test src/mcp-tools/telegram-menu.test.ts
```

Then, in a chat with a bot that has menus switched on, ask the agent to send you a menu with two pages, a toggle and an action button. Turning the page and flipping the toggle should answer instantly; the action button shows ⏳ and the agent replies.

### Try it without NanoClaw

`demo.ts` runs the same menu code against a bot of your own, with a stand-in for the agent. Use a bot NanoClaw does not poll:

```bash
TG_BOT_TOKEN=<test bot token> TG_ALLOWED_USER=<your numeric user id> \
  pnpm exec tsx .claude/skills/add-telegram-menus/demo.ts
```

## How a tap is checked

A menu tap is trusted only as far as Telegram vouches for it. The identity used is the one in Telegram's own callback, never anything inside the button's data.

1. Button data that does not start with `ncm:` is not a menu tap and goes on to NanoClaw's own handling.
2. The menu must exist and be less than a week past its last use. Otherwise the dead buttons are removed.
3. The tap must come from the same bot, chat and message the menu was sent as.
4. In a private chat the person tapping must be the person the menu was sent to. In a group they must be someone the chat accepts messages from: an owner, admin or member of the agent group, or anyone when the chat's unknown-sender policy is `public` and the wiring does not require known senders. Anyone else's tap is dropped without a reply.
5. The button must be on the screen now showing, in the current version of the menu. Buttons from before a replace are dead.
6. An action tap enters through `routeInbound`, so sender approval, access gates and session routing apply as they do to typed text. A repeat action tap by the same person is dropped while the first is still with the agent.

## Notes

- **Private chats and groups.** In a private chat the chat id is the person's user id, which makes them the menu's only owner. A group menu has no single owner: every member the router would accept a typed message from may tap it, and it is one shared view, so a page turn or a toggle changes it for everyone. Forum topics are not addressed; in a group with topics the menu goes to the main topic.
- **No toasts.** The adapter answers every tap with no text before a handler runs, so a tap cannot show a popup. An action button shows ⏳ on itself and a typing indicator instead.
- **State lives in `data/telegram-menus/`**, one small JSON file per menu, written owner-only. No database migration. Deleting the folder only makes existing menus stop working.
- **An action tap is not a real Telegram message.** Its id is `<chat>:menutap-<callback id>`, so the agent cannot react to it or reply-quote it.

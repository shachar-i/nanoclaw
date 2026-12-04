# Remove Telegram Menus

Idempotent — safe to run even if some steps were never applied.

## 1. Delete the copied files (both trees)

```bash
rm -f src/modules/telegram-menus/menu.ts \
      src/modules/telegram-menus/menu.test.ts \
      src/modules/telegram-menus/store.ts \
      src/modules/telegram-menus/service.ts \
      src/modules/telegram-menus/service.test.ts \
      src/modules/telegram-menus/index.ts \
      src/modules/telegram-menus/index.test.ts \
      src/modules/telegram-menus/stored-tap.test.ts \
      container/agent-runner/src/mcp-tools/telegram-menu-model.ts \
      container/agent-runner/src/mcp-tools/telegram-menu.ts \
      container/agent-runner/src/mcp-tools/telegram-menu.test.ts \
      container/agent-runner/src/mcp-tools/telegram-menu.instructions.md
rmdir src/modules/telegram-menus 2>/dev/null || true
```

## 2. Unregister the host module

In `src/modules/index.ts`, delete the line:

```
import './telegram-menus/index.js';
```

## 3. Unregister the container tool

In `container/agent-runner/src/mcp-tools/index.ts`, delete the line:

```
import './telegram-menu.js';
```

## 4. Remove the setting and the stored menus

Delete the `TELEGRAM_MENUS_INSTANCES` line from `.env` if you set it, and the stored menus:

```bash
rm -rf data/telegram-menus
```

## 5. Rebuild and restart

```bash
pnpm run build
```

Then restart the host. The skill adds no dependency and no Dockerfile change, so nothing else is left behind. Agents lose `send_menu` at their next container start. Menus already in chats keep their buttons, but a tap on one does nothing; `ask_user_question` and `send_card` are unaffected.

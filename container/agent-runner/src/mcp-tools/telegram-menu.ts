/**
 * Telegram menu MCP tool: send_menu.
 *
 * The agent describes a whole menu once. The tool validates it here, so a
 * mistake comes back as a tool error the agent can fix, then writes a `system`
 * row the host turns into one Telegram message with buttons. The host answers
 * with a result row, which this tool waits for briefly: Telegram can still
 * refuse a menu, and the agent should hear that rather than assume it showed.
 *
 * Page turns, toggles and choices never come back here. An `action` tap arrives
 * later as an ordinary chat message, so the agent ends its turn after sending.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { findByName, getAllDestinations } from '../destinations.js';
import { findQuestionResponse, markCompleted } from '../db/messages-in.js';
import { getDeliveryStatus, writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import { isMenuId, MenuError, parseMenu } from './telegram-menu-model.js';
import type { McpToolDefinition } from './types.js';

/** How long the tool waits for the host's result. Tests shorten it. */
export const menuWait = { totalMs: 20_000, stepMs: 500 };

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

function destinationList(): string {
  return (
    getAllDestinations()
      .map((d) => d.name)
      .join(', ') || '(none)'
  );
}

function resolveTelegramChat(to: string): { channelType: string; platformId: string } | { error: string } {
  const dest = findByName(to);
  if (!dest) return { error: `Unknown destination "${to}". Known: ${destinationList()}` };
  if (dest.type !== 'channel' || !dest.channelType || !dest.platformId)
    return { error: `"${to}" is not a chat destination` };
  if (dest.channelType !== 'telegram') {
    return { error: `menus are a Telegram feature; "${to}" is on ${dest.channelType}. Use ask_user_question there.` };
  }
  return { channelType: dest.channelType, platformId: dest.platformId };
}

const BUTTON_HELP =
  'Each button is { label } plus exactly one of: goto (a screen id), toggle (a state key, shown as ✅/⬜), ' +
  'choice (a state key) with value (one of several, shown with ●), action (a short id sent to you when tapped), ' +
  'url (opens a link), copy (copies text).';

export const sendMenu: McpToolDefinition = {
  tool: {
    name: 'send_menu',
    description:
      'Telegram only. Send one message with buttons that updates in place: screens, pages, toggles and choices. ' +
      'Page turns, screen changes, toggles and choices are handled instantly without you. Only a button with `action` reaches you: ' +
      'it arrives later as a normal message from the person starting with "[menu tap]", with the action id and the current state. ' +
      'So describe the whole menu in one call and end your turn. Pass `replace` with a menu id to update that menu in place ' +
      '(for example to show a result or a confirmation) instead of sending a new message. ' +
      'In a group the menu is shared: every approved member can tap it, everyone sees the same page and toggles, and each action tap arrives under the name of the person who tapped.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name (the same one you send_message to).' },
        screens: {
          type: 'array',
          description:
            'The screens. Each is { id, text, rows } or { id, pages, rows }. `text` is Telegram HTML (one page); `pages` is a list of HTML texts ' +
            'and gets ◀ 1/3 ▶ buttons automatically. `rows` is a list of rows, each a list of buttons; omit it for a screen without buttons. ' +
            BUTTON_HELP,
          items: { type: 'object' },
        },
        state: {
          type: 'object',
          description:
            'Starting values: true/false for a toggle key, one of its values for a choice key. Extra keys are allowed and are sent back to you with every action tap.',
        },
        start: { type: 'string', description: 'Id of the screen to show first. Default: the first screen.' },
        replace: {
          type: 'string',
          description:
            'Menu id returned by an earlier send_menu. The message is edited in place; values the person already set are kept unless you give them in `state`. If that menu is gone, a new message is sent.',
        },
      },
      required: ['to', 'screens'],
    },
  },
  async handler(args, context) {
    const to = args.to as string;
    if (!to) return err('to (the destination name) is required');

    const chat = resolveTelegramChat(to);
    if ('error' in chat) return err(chat.error);

    const menu = { screens: args.screens, state: args.state, start: args.start };
    try {
      parseMenu(menu);
    } catch (error) {
      if (error instanceof MenuError) return err(`the menu is not valid: ${error.message}`);
      throw error;
    }

    const replacing = args.replace !== undefined && args.replace !== '';
    if (replacing && !isMenuId(args.replace)) return err('replace must be a menu id returned by send_menu');
    const menuId = replacing ? (args.replace as string) : randomBytes(6).toString('hex');
    const resultId = `menu-${Date.now()}-${randomBytes(4).toString('hex')}`;

    await writeMessageOut({
      id: resultId,
      kind: 'system',
      content: JSON.stringify({
        action: 'telegram_menu',
        resultId,
        menuId,
        channelType: chat.channelType,
        platformId: chat.platformId,
        menu,
      }),
    });
    log(`send_menu: ${menuId} -> ${chat.platformId}`);

    const deadline = Date.now() + menuWait.totalMs;
    while (Date.now() < deadline) {
      if (context?.signal.aborted) return err('send_menu cancelled');
      const deliveryFailed = getDeliveryStatus(resultId) === 'failed';
      const response = findQuestionResponse(resultId);
      if (response) {
        markCompleted([response.id]);
        const { outcome } = JSON.parse(response.content) as {
          outcome?: { ok?: boolean; error?: string; replaced?: boolean };
        };
        if (!outcome?.ok) return err(`the menu was not sent: ${outcome?.error ?? 'unknown reason'}`);
        return ok(
          outcome.replaced
            ? `Menu ${menuId} updated in place in "${to}".`
            : `Menu sent to "${to}" (menu id: ${menuId}). Action taps arrive as messages starting "[menu tap]"; end your turn unless you have more to do.`,
        );
      }
      if (deliveryFailed) return err('the menu could not be delivered');
      try {
        await sleep(menuWait.stepMs, undefined, { signal: context?.signal });
      } catch (error) {
        if (context?.signal.aborted) return err('send_menu cancelled');
        throw error;
      }
    }
    return ok(`Menu queued for "${to}" (menu id: ${menuId}), but delivery was not confirmed yet.`);
  },
};

registerTools([sendMenu]);

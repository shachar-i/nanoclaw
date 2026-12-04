/**
 * Telegram menus — wiring into NanoClaw.
 *
 * Two registrations, both through hooks core already offers:
 *
 *   - the `telegram_menu` delivery action sends (or replaces) a menu the agent
 *     described with the `send_menu` tool;
 *   - a question action handler sees every button tap first and claims the
 *     ones whose data starts with `ncm:`.
 *
 * Menus go straight to the Bot API as HTML with an inline keyboard. The Chat
 * SDK adapter cannot edit a message and keep its buttons, and has no folded
 * quotes, so the delivery path's own renderer is not used. This is the same
 * direct call the Telegram channel makes for its connect-group prompt.
 *
 * An action tap is handed to the router as an ordinary inbound message from
 * the person who tapped, so sender approval, access gates and session routing
 * apply to it exactly as they do to typed text.
 */
import path from 'path';

import type { Adapter, ActionEvent } from 'chat';

import { registerQuestionActionHandler } from '../../channels/question-render-registry.js';
import { DATA_DIR } from '../../config.js';
import { getDb, hasTable } from '../../db/connection.js';
import {
  getMessagingGroup,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
  getMessagingGroupForOwnDestination,
} from '../../db/messaging-groups.js';
import { registerDeliveryAction } from '../../delivery.js';
import { readEnvFile } from '../../env.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { routeInbound } from '../../router.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { MessagingGroup, Session } from '../../types.js';
import { MenuService, type RoutedTap, type SendOutcome, type TelegramResult } from './service.js';
import { canAccessAgentGroup } from '../permissions/access.js';
import { MenuStore, type MenuRecord } from './store.js';

/** Env key holding the bot token of an adapter instance, or null when it is not a Telegram instance. */
export function tokenEnvKey(instance: string): string | null {
  if (instance === 'telegram') return 'TELEGRAM_BOT_TOKEN';
  if (!instance.startsWith('telegram-')) return null;
  return `TELEGRAM_BOT_TOKEN_${instance.slice('telegram-'.length).toUpperCase().replace(/-/g, '_')}`;
}

/**
 * Which bots may send menus. `TELEGRAM_MENUS_INSTANCES` unset or empty means
 * every Telegram bot; otherwise a comma list of instance names, where
 * `default` is the main bot and `trip` is the `telegram-trip` instance.
 */
export function menusEnabledFor(instance: string): boolean {
  const raw = readEnvFile(['TELEGRAM_MENUS_INSTANCES']).TELEGRAM_MENUS_INSTANCES ?? '';
  const names = raw
    .split(',')
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) return true;
  return names.some(
    (n) =>
      (n === 'default' || n === 'telegram' ? 'telegram' : n.startsWith('telegram-') ? n : `telegram-${n}`) === instance,
  );
}

async function botApi(instance: string, method: string, body: Record<string, unknown>): Promise<TelegramResult> {
  const key = tokenEnvKey(instance);
  const token = key ? readEnvFile([key])[key] : undefined;
  if (!token) return { ok: false, status: 0, description: `no bot token for instance ${instance}` };
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: unknown };
  return { ok: res.ok && json.ok === true, status: res.status, description: json.description, result: json.result };
}

/**
 * Who may tap a group menu: the people the router would accept a typed message
 * from in that chat. Page turns and toggles never reach the router, so the same
 * rule is applied to them here; an action tap is checked again by the router.
 */
async function mayTapGroupMenu(record: MenuRecord, fromId: string): Promise<boolean> {
  const mg = await getMessagingGroupByPlatform('telegram', `telegram:${record.chatId}`, record.instance);
  if (!mg) return false;
  const wiring = await getMessagingGroupAgentByPair(mg.id, record.agentGroupId);
  if (!wiring) return false;
  if (mg.unknown_sender_policy === 'public' && wiring.sender_scope !== 'known') return true;
  return (await canAccessAgentGroup(`telegram:${fromId}`, record.agentGroupId)).allowed;
}

/** The tap as the router sees a typed Telegram message: same fields, same sender. */
async function routeTap(tap: RoutedTap): Promise<void> {
  await routeInbound({
    channelType: 'telegram',
    instance: tap.instance,
    platformId: `telegram:${tap.chatId}`,
    threadId: tap.threadId,
    message: {
      id: tap.id,
      kind: 'chat-sdk',
      timestamp: tap.timestamp,
      isMention: true,
      isGroup: tap.isGroup,
      content: JSON.stringify({
        id: tap.id,
        threadId: tap.threadId,
        text: tap.text,
        author: {
          userId: tap.fromId,
          userName: tap.fromUserName ?? '',
          fullName: tap.fromName,
          isBot: false,
          isMe: false,
        },
        metadata: { dateSent: tap.timestamp, edited: false },
        attachments: [],
        isMention: true,
        senderId: tap.fromId,
        sender: tap.fromName,
        senderName: tap.fromName,
        menuTap: tap.menuTap,
      }),
    },
  });
}

export const menuService = new MenuService({
  store: new MenuStore(path.join(DATA_DIR, 'telegram-menus')),
  api: botApi,
  route: routeTap,
  mayTap: mayTapGroupMenu,
  now: () => Date.now(),
  log,
  schedule: (fn, ms) => {
    setTimeout(fn, ms).unref();
  },
});

/**
 * The chat this session may put a menu in, resolved the way the delivery path
 * resolves a normal send: the session's own chat first, then a chat the agent
 * holds a destination for. A menu reaches the Bot API around the delivery
 * path's own check, so the same rule is applied here rather than assumed.
 */
async function resolveChat(content: Record<string, unknown>, session: Session): Promise<MessagingGroup | string> {
  const channelType = typeof content.channelType === 'string' ? content.channelType : '';
  const platformId = typeof content.platformId === 'string' ? content.platformId : '';
  if (channelType !== 'telegram' || !platformId) return 'menus are a Telegram feature';

  const origin = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
  if (origin && origin.channel_type === channelType && origin.platform_id === platformId) return origin;

  const own = await getMessagingGroupForOwnDestination(session.agent_group_id, channelType, platformId);
  if (own) return own;

  // Without the agent-to-agent module there is no destinations table, and core lets an agent send to any known chat.
  if (await hasTable(getDb(), 'agent_destinations')) return 'this agent has no destination for that chat';
  return (await getMessagingGroupByPlatform(channelType, platformId)) ?? 'unknown chat';
}

async function sendFromAgent(content: Record<string, unknown>, session: Session): Promise<SendOutcome> {
  const mg = await resolveChat(content, session);
  if (typeof mg === 'string') return { ok: false, error: mg };
  if (mg.detached_at) return { ok: false, error: 'the bot was removed from that chat' };
  const instance = mg.instance ?? mg.channel_type;
  if (!tokenEnvKey(instance)) return { ok: false, error: 'menus are a Telegram feature' };
  if (!menusEnabledFor(instance)) return { ok: false, error: 'menus are not switched on for this bot' };

  const chatId = mg.platform_id.split(':').slice(1).join(':');
  if (!/^-?[1-9][0-9]*$/.test(chatId)) return { ok: false, error: 'that chat has no usable Telegram id' };
  // In a private chat the chat id is the person's own user id, which makes them the owner. A group menu has none.
  const isGroup = mg.is_group === 1 || chatId.startsWith('-');

  return menuService.sendMenu({
    menuId: typeof content.menuId === 'string' ? content.menuId : '',
    instance,
    chatId,
    ownerId: isGroup ? null : chatId,
    agentGroupId: session.agent_group_id,
    menu: content.menu,
  });
}

registerDeliveryAction(
  'telegram_menu',
  async (content, session) => {
    const outcome = await sendFromAgent(content, session);
    if (!outcome.ok) log.warn('Telegram menu refused', { sessionId: session.id, reason: outcome.error });
    // Tell the waiting send_menu tool what happened; it reads this row by its questionId.
    const resultId = typeof content.resultId === 'string' ? content.resultId : '';
    if (!resultId) return;
    await writeSessionMessage(session.agent_group_id, session.id, {
      id: `menu-result-${resultId}`,
      kind: 'system',
      timestamp: new Date().toISOString(),
      content: JSON.stringify({ type: 'menu_result', questionId: resultId, outcome }),
      trigger: false,
    });
  },
  unguarded('sends one message to a chat the session agent may already send to; same reach as send_message'),
);

interface CallbackQuery {
  id?: unknown;
  from?: { id?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown };
  message?: { message_id?: unknown; chat?: { id?: unknown } };
}

export async function handleMenuAction(event: ActionEvent, _adapter: Adapter, instance: string): Promise<boolean> {
  if (!event.actionId.startsWith('ncm:')) return false;
  // Identity comes from Telegram's own callback object, not from the button data.
  const cq = (event.raw ?? {}) as CallbackQuery;
  const fromId = cq.from?.id;
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (
    typeof fromId !== 'number' ||
    typeof chatId !== 'number' ||
    typeof messageId !== 'number' ||
    !tokenEnvKey(instance)
  ) {
    log.warn('Telegram menu tap without a usable callback — dropped', { instance });
    return true;
  }
  const name = [cq.from?.first_name, cq.from?.last_name].filter((p) => typeof p === 'string' && p).join(' ');
  /* eslint-disable no-catch-all/no-catch-all -- a failed menu edit must not surface as an unhandled error in the adapter's tap dispatch */
  try {
    await menuService.handleTap({
      instance,
      data: event.actionId,
      callbackId: typeof cq.id === 'string' ? cq.id : String(Date.now()),
      fromId: String(fromId),
      fromName: name || String(fromId),
      fromUserName: typeof cq.from?.username === 'string' ? cq.from.username : undefined,
      chatId: String(chatId),
      messageId,
      threadId: event.threadId,
    });
  } catch (err) {
    log.warn('Telegram menu tap failed', { instance, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
  return true;
}

registerQuestionActionHandler(handleMenuAction);

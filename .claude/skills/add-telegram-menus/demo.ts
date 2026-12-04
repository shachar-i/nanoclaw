/**
 * Telegram menus — try the real menu code against a bot of your own, without
 * NanoClaw running. Not installed by the skill; run it from this folder.
 *
 *   TG_BOT_TOKEN=<a test bot's token> TG_ALLOWED_USER=<your numeric user id> \
 *     pnpm exec tsx .claude/skills/add-telegram-menus/demo.ts [minutes]
 *
 * Use a bot NanoClaw does not poll: this script long-polls getUpdates, and two
 * pollers on one token steal each other's messages.
 *
 * Send the bot any message to get the menu. Page turns, toggles and choices are
 * answered by the same MenuService the host uses. There is no agent here, so an
 * action tap is printed and answered by a small stand-in below.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { MenuService, type RoutedTap, type TelegramResult } from './service.js';
import { MenuStore } from './store.js';

const TOKEN = process.env.TG_BOT_TOKEN ?? '';
const ALLOWED = process.env.TG_ALLOWED_USER ?? '';
const MINUTES = Number(process.argv[2] ?? 20);
const INSTANCE = 'telegram';

if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(TOKEN) || !/^\d+$/.test(ALLOWED)) {
  console.error('Set TG_BOT_TOKEN and TG_ALLOWED_USER (your numeric Telegram user id).');
  process.exit(1);
}

async function api(method: string, body: Record<string, unknown>, timeoutMs = 20_000): Promise<TelegramResult> {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: unknown };
  return { ok: res.ok && json.ok === true, status: res.status, description: json.description, result: json.result };
}

const HOME = [{ label: '🏠 Menu', goto: 'home' }];
const MENU = {
  screens: [
    {
      id: 'home',
      text: '<b>Menu demo</b>\nPick a screen. Every button edits this same message.',
      rows: [
        [
          { label: '📖 Pages', goto: 'pages' },
          { label: '⚙️ Settings', goto: 'settings' },
        ],
        [
          { label: '🤖 Ask the agent', goto: 'agent' },
          { label: '🔗 Links', goto: 'links' },
        ],
      ],
    },
    {
      id: 'pages',
      pages: [
        '<b>What this is</b>\n\nOne message with <b>buttons</b>. Tap ▶ to turn the page. The message is <i>edited in place</i>, so the chat does not fill up.',
        '<b>Formatting</b>\n\nEach page is HTML: <b>bold</b>, <i>italic</i>, <u>underline</u>, <code>code</code>, <span class="tg-spoiler">a spoiler</span> and <a href="https://core.telegram.org/bots/api">links</a>.',
        `<b>Folded quote</b>\n\nLong detail can start folded. Tap it to open:\n<blockquote expandable>${Array.from({ length: 12 }, (_, i) => `Detail line ${i + 1}`).join('\n')}</blockquote>`,
        '<b>The end</b>\n\n◀ goes back, 🏠 returns to the menu.',
      ],
      rows: [HOME],
    },
    {
      id: 'settings',
      text: '<b>Settings</b>\nFlip a toggle or pick one language. None of this needs the agent. 💾 Save does.',
      rows: [
        [{ label: 'Morning briefing', toggle: 'briefing' }],
        [{ label: 'Weekend mode', toggle: 'weekend' }],
        [
          { label: 'EN', choice: 'lang', value: 'en' },
          { label: 'HE', choice: 'lang', value: 'he' },
          { label: 'DE', choice: 'lang', value: 'de' },
        ],
        [{ label: '💾 Save', action: 'save_settings' }],
        HOME,
      ],
    },
    {
      id: 'agent',
      text: '<b>Ask the agent</b>\nThese buttons start an agent turn. The tap reaches the agent as a message from you.',
      rows: [[{ label: '👋 Say hello', action: 'hello' }], HOME],
    },
    {
      id: 'links',
      text: '<b>Links</b>\nThese two never reach the bot: one opens a page, the other copies text.',
      rows: [
        [{ label: '🌐 Bot API docs', url: 'https://core.telegram.org/bots/api#inlinekeyboardmarkup' }],
        [{ label: '📋 Copy a code', copy: 'DEMO-4821' }],
        HOME,
      ],
    },
  ],
  state: { briefing: true, lang: 'en' },
};

const service: MenuService = new MenuService({
  store: new MenuStore(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-menus-demo-'))),
  api: (_instance, method, body) => api(method, body),
  route: standInAgent,
  mayTap: async () => false,
  now: () => Date.now(),
  log: {
    info: (msg, data) => console.log(msg, data ?? ''),
    warn: (msg, data) => console.log('WARN', msg, data ?? ''),
  },
  schedule: (fn, ms) => {
    setTimeout(fn, ms).unref();
  },
});

function send(chatId: string, menuId: string, menu: unknown) {
  return service.sendMenu({ menuId, instance: INSTANCE, chatId, ownerId: chatId, agentGroupId: 'demo', menu });
}

/** What an agent would do with an action tap, reduced to three fixed answers. */
async function standInAgent(tap: RoutedTap): Promise<void> {
  console.log(`--- the agent would receive, from ${tap.fromName} (${tap.fromId}):\n${tap.text}\n---`);
  const { menuId, action } = tap.menuTap;
  const state = tap.text.split('\n').find((l) => l.startsWith('state: ')) ?? 'state: (none)';
  // The agent answers after its turn, not inside the tap: reply a moment later.
  setTimeout(() => {
    const reply =
      action === 'save_settings'
        ? send(tap.chatId, menuId, {
            screens: [
              {
                id: 'confirm',
                text: `<b>Save these settings?</b>\n<code>${state}</code>`,
                rows: [
                  [
                    { label: '✅ Yes', action: 'confirm_save' },
                    { label: '↩ Back', action: 'back' },
                  ],
                ],
              },
            ],
          })
        : action === 'confirm_save'
          ? send(tap.chatId, menuId, { screens: [{ id: 'done', text: '✅ <b>Saved.</b> This menu is now closed.' }] })
          : action === 'back'
            ? send(tap.chatId, menuId, { ...MENU, start: 'settings' })
            : api('sendMessage', { chat_id: tap.chatId, text: `The agent got your tap:\n\n${tap.text}` });
    void reply.then((r) => console.log('stand-in agent replied:', JSON.stringify(r).slice(0, 200)));
  }, 1500);
}

interface Update {
  update_id: number;
  message?: { chat: { id: number; type: string }; from?: { id: number } };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; first_name?: string; last_name?: string; username?: string };
    message?: { message_id: number; chat: { id: number } };
  };
}

async function handle(update: Update): Promise<void> {
  const cq = update.callback_query;
  if (cq?.message) {
    // The Chat SDK adapter answers every tap with no text; do the same here.
    void api('answerCallbackQuery', { callback_query_id: cq.id });
    const claimed = await service.handleTap({
      instance: INSTANCE,
      data: cq.data ?? '',
      callbackId: cq.id,
      fromId: String(cq.from.id),
      fromName: [cq.from.first_name, cq.from.last_name].filter(Boolean).join(' ') || String(cq.from.id),
      fromUserName: cq.from.username,
      chatId: String(cq.message.chat.id),
      messageId: cq.message.message_id,
      threadId: `telegram:${cq.message.chat.id}`,
    });
    console.log(`tap ${cq.data} from ${cq.from.id}: ${claimed ? 'handled by menus' : 'not a menu tap'}`);
    return;
  }
  const m = update.message;
  if (m && m.chat.type === 'private' && String(m.from?.id) === ALLOWED) {
    const menuId = Math.random().toString(36).slice(2, 12).padEnd(10, '0');
    console.log(
      'message received -> sending menu',
      menuId,
      JSON.stringify(await send(String(m.chat.id), menuId, MENU)),
    );
  }
}

async function main(): Promise<void> {
  const me = await api('getMe', {});
  if (!me.ok) throw new Error(`getMe failed: ${me.description}`);
  console.log(`@${(me.result as { username: string }).username} running for ${MINUTES} min; send it any message`);
  const end = Date.now() + MINUTES * 60_000;
  let offset: number | undefined;
  while (Date.now() < end) {
    let res: TelegramResult;
    try {
      res = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35_000);
    } catch (err) {
      console.log('network error:', String(err));
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (!res.ok) throw new Error(`getUpdates failed: ${res.description}`);
    for (const update of res.result as Update[]) {
      offset = update.update_id + 1;
      await handle(update).catch((err: unknown) => console.log('handler error:', String(err)));
    }
  }
  if (offset) await api('getUpdates', { offset, timeout: 0 });
  console.log("time's up, stopped");
}

void main();

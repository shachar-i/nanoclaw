/**
 * Telegram menus — sending, replacing and tapping, against a recorded Bot API
 * and a real on-disk store. The checks on who tapped what are the point of
 * this file: each refusal must leave the menu and the agent untouched.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BUSY_MS, MenuService, type RoutedTap, type Tap, type TelegramResult } from './service.js';
import { MAX_MENUS, MENU_TTL_MS, MenuStore } from './store.js';

const MENU = {
  screens: [
    {
      id: 'home',
      text: '<b>Home</b>',
      rows: [[{ label: 'Settings', goto: 'settings' }], [{ label: 'Pages', goto: 'pages' }]],
    },
    {
      id: 'settings',
      text: 'Settings',
      rows: [
        [{ label: 'Briefing', toggle: 'briefing' }],
        [
          { label: 'EN', choice: 'lang', value: 'en' },
          { label: 'HE', choice: 'lang', value: 'he' },
        ],
        [{ label: '💾 Save', action: 'save_settings' }],
      ],
    },
    { id: 'pages', pages: ['one', 'two'] },
  ],
  state: { lang: 'en' },
};

const ID = 'abc123def456';
const OWNER = '8001';

interface Call {
  instance: string;
  method: string;
  body: Record<string, unknown>;
}

let dir: string;
let store: MenuStore;
let calls: Call[];
let routed: RoutedTap[];
let timers: Array<{ fn: () => void; ms: number }>;
let now: number;
let reply: (call: Call) => TelegramResult;
let routeFails: boolean;
let members: Set<string>;
let service: MenuService;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-menus-'));
  store = new MenuStore(path.join(dir, 'menus'));
  calls = [];
  routed = [];
  timers = [];
  now = 1_800_000_000_000;
  routeFails = false;
  members = new Set(['8001', '8002']);
  reply = (call) =>
    call.method === 'sendMessage' ? { ok: true, status: 200, result: { message_id: 55 } } : { ok: true, status: 200 };
  service = new MenuService({
    store,
    api: async (instance, method, body) => {
      const call = { instance, method, body };
      calls.push(call);
      return reply(call);
    },
    route: async (tap) => {
      if (routeFails) throw new Error('router down');
      routed.push(tap);
    },
    now: () => now,
    log: { info: () => undefined, warn: () => undefined },
    schedule: (fn, ms) => timers.push({ fn, ms }),
    mayTap: async (_record, fromId) => members.has(fromId),
  });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function send(over: Record<string, unknown> = {}) {
  return service.sendMenu({
    menuId: ID,
    instance: 'telegram-trackb',
    chatId: OWNER,
    ownerId: OWNER,
    agentGroupId: 'ag-1',
    menu: MENU,
    ...over,
  });
}

function tap(token: string, over: Partial<Tap> = {}, version = 1): Promise<boolean> {
  return service.handleTap({
    instance: 'telegram-trackb',
    data: `ncm:${ID}:${version.toString(36)}:${token}`,
    callbackId: `cb-${calls.length}`,
    fromId: OWNER,
    fromName: 'Dana',
    chatId: OWNER,
    messageId: 55,
    threadId: `telegram:${OWNER}`,
    ...over,
  });
}

function labels(call: Call): string[][] {
  const markup = call.body.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> };
  return markup.inline_keyboard.map((row) => row.map((b) => b.text));
}

describe('sendMenu', () => {
  it('sends one HTML message with the first screen and remembers who owns it', async () => {
    expect(await send()).toEqual({ ok: true, menuId: ID, messageId: 55, replaced: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      instance: 'telegram-trackb',
      method: 'sendMessage',
      body: { chat_id: OWNER, text: '<b>Home</b>', parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
    });
    expect(labels(calls[0])).toEqual([['Settings'], ['Pages']]);
    expect(store.get(ID, now)).toMatchObject({
      ownerId: OWNER,
      messageId: 55,
      version: 1,
      state: { lang: 'en', briefing: false },
    });
  });

  it('refuses an invalid menu without calling Telegram, and says why', async () => {
    const outcome = await send({ menu: { screens: [{ id: 'a', text: '<p>x</p>' }] } });
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { error: string }).error).toContain('not valid Telegram HTML');
    expect(calls).toHaveLength(0);
    expect(store.get(ID, now)).toBeUndefined();
  });

  it('reports what Telegram said when it refuses the message, and stores nothing', async () => {
    reply = () => ({ ok: false, status: 400, description: "Bad Request: can't parse entities" });
    expect(await send()).toEqual({ ok: false, error: "Telegram refused the menu: Bad Request: can't parse entities" });
    expect(store.get(ID, now)).toBeUndefined();
  });

  it('throws on a rate limit or a server error, so the delivery is retried', async () => {
    reply = () => ({ ok: false, status: 429, description: 'Too Many Requests' });
    await expect(send()).rejects.toThrow('429');
  });

  it('sends a buttonless screen without an empty keyboard', async () => {
    await send({ menu: { screens: [{ id: 'done', text: 'Saved.' }] } });
    expect(calls[0].body.reply_markup).toBeUndefined();
  });

  it('replaces an existing menu in place, keeps what the person set, and kills the old buttons', async () => {
    await send();
    await tap('b0.0.0');
    await tap('b1.0.0');
    calls = [];

    expect(await send()).toEqual({ ok: true, menuId: ID, messageId: 55, replaced: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'editMessageText', body: { message_id: 55, text: 'Settings' } });
    expect(labels(calls[0])[0]).toEqual(['✅ Briefing']);
    expect(store.get(ID, now)).toMatchObject({ version: 2, state: { briefing: true } });

    calls = [];
    await tap('b1.0.0', {}, 1);
    expect(calls).toHaveLength(0);
    expect(store.get(ID, now)?.state.briefing).toBe(true);
  });

  it('lets the agent reset a value on replace by naming it in state', async () => {
    await send();
    await tap('b0.0.0');
    await tap('b1.0.0');
    await send({ menu: { ...MENU, state: { lang: 'he', briefing: false } } });
    expect(store.get(ID, now)?.state).toEqual({ lang: 'he', briefing: false });
  });

  it('sends a fresh message when the replaced one was deleted', async () => {
    await send();
    calls = [];
    reply = (call) =>
      call.method === 'editMessageText'
        ? { ok: false, status: 400, description: 'Bad Request: message to edit not found' }
        : { ok: true, status: 200, result: { message_id: 77 } };
    expect(await send()).toEqual({ ok: true, menuId: ID, messageId: 77, replaced: false });
    expect(calls.map((c) => c.method)).toEqual(['editMessageText', 'sendMessage']);
    expect(store.get(ID, now)?.messageId).toBe(77);
  });

  it('refuses to replace a menu that belongs to another agent or chat', async () => {
    await send();
    calls = [];
    expect(await send({ agentGroupId: 'ag-other' })).toEqual({
      ok: false,
      error: 'that menu id belongs to another chat',
    });
    expect(await send({ chatId: '9002', ownerId: '9002' })).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });

  it('refuses a menu id that could not be a file name', async () => {
    expect(await send({ menuId: '../../etc/passwd' })).toEqual({ ok: false, error: 'invalid menu id' });
  });
});

describe('handleTap — instant buttons', () => {
  beforeEach(async () => {
    await send();
    calls = [];
  });

  it('leaves taps that are not menu taps to NanoClaw', async () => {
    expect(await service.handleTap({ ...({} as Tap), data: 'ncq:q1:0' })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('changes screen by editing the same message, with no agent turn', async () => {
    expect(await tap('b0.0.0')).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'editMessageText',
      body: { chat_id: OWNER, message_id: 55, text: 'Settings' },
    });
    expect(labels(calls[0])).toEqual([['⬜ Briefing'], ['● EN', 'HE'], ['💾 Save']]);
    expect(routed).toHaveLength(0);
  });

  it('flips a toggle, picks a choice and turns a page, saving each step', async () => {
    await tap('b0.0.0');
    await tap('b1.0.0');
    await tap('b1.1.1');
    expect(labels(calls[2])).toEqual([['✅ Briefing'], ['EN', '● HE'], ['💾 Save']]);
    expect(store.get(ID, now)?.state).toEqual({ lang: 'he', briefing: true });

    await send({ menu: { ...MENU, start: 'pages' } });
    calls = [];
    await tap('p2.1', {}, 2);
    expect(calls[0].body.text).toBe('two');
    expect(labels(calls[0])).toEqual([['◀', '2 / 2', '·']]);
  });

  it('applies two quick taps one after the other, never both on the old state', async () => {
    await tap('b0.0.0');
    await Promise.all([tap('b1.0.0'), tap('b1.1.1')]);
    expect(store.get(ID, now)?.state).toEqual({ lang: 'he', briefing: true });
  });

  it('forgets a menu whose message was deleted', async () => {
    reply = () => ({ ok: false, status: 400, description: 'Bad Request: message to edit not found' });
    await tap('b0.0.0');
    expect(store.get(ID, now)).toBeUndefined();
  });
});

describe('handleTap — who may tap', () => {
  beforeEach(async () => {
    await send();
    calls = [];
  });

  it.each([
    ['another person', { fromId: '6666' }],
    ['another chat', { chatId: '6666' }],
    ['another message', { messageId: 56 }],
    ['another bot', { instance: 'telegram' }],
  ])('drops a tap from %s and changes nothing', async (_name, over) => {
    expect(await tap('b0.0.0', over)).toBe(true);
    expect(await tap('b1.2.0', over)).toBe(true);
    expect(calls).toHaveLength(0);
    expect(routed).toHaveLength(0);
    expect(store.get(ID, now)?.view).toEqual({ screen: 0, page: 0 });
  });

  it('drops a button that is not on the screen now showing', async () => {
    await tap('b1.2.0');
    expect(calls).toHaveLength(0);
    expect(routed).toHaveLength(0);
  });

  it('drops malformed menu data without passing it on', async () => {
    expect(await service.handleTap({ ...({} as Tap), data: 'ncm:../../x' })).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('removes the buttons of an expired menu on the next tap', async () => {
    now += MENU_TTL_MS + 1;
    await tap('b0.0.0');
    expect(calls).toEqual([
      {
        instance: 'telegram-trackb',
        method: 'editMessageReplyMarkup',
        body: { chat_id: OWNER, message_id: 55, reply_markup: { inline_keyboard: [] } },
      },
    ]);
    expect(store.get(ID, now)).toBeUndefined();
  });
});

describe('handleTap — action buttons', () => {
  beforeEach(async () => {
    await send();
    await tap('b0.0.0');
    await tap('b1.0.0');
    calls = [];
  });

  it('hands the tap to the agent as a message from the owner, with the label, action and state', async () => {
    await tap('b1.2.0', { callbackId: 'cb-9', fromName: 'Dana Levi', fromUserName: 'dana' });
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({
      instance: 'telegram-trackb',
      isGroup: false,
      chatId: OWNER,
      threadId: `telegram:${OWNER}`,
      id: `${OWNER}:menutap-cb-9`,
      fromId: OWNER,
      fromName: 'Dana Levi',
      fromUserName: 'dana',
      menuTap: {
        menuId: ID,
        action: 'save_settings',
        label: '💾 Save',
        screen: 'settings',
        state: { lang: 'en', briefing: true },
      },
    });
    expect(routed[0].text).toBe(
      `[menu tap] 💾 Save\naction: save_settings · menu: ${ID} · screen: settings\nstate: briefing=on, lang=en`,
    );
  });

  it('shows ⏳ on the tapped button and a typing indicator while the agent works', async () => {
    await tap('b1.2.0');
    expect(calls.map((c) => c.method)).toEqual(['editMessageText', 'sendChatAction']);
    expect(labels(calls[0])[2]).toEqual(['⏳ 💾 Save']);
  });

  it('drops a repeat action tap while the first is still with the agent, but keeps toggles working', async () => {
    await tap('b1.2.0');
    await tap('b1.2.0');
    expect(routed).toHaveLength(1);
    calls = [];
    await tap('b1.0.0');
    expect(labels(calls[0])).toEqual([['⬜ Briefing'], ['● EN', 'HE'], ['⏳ 💾 Save']]);
  });

  it('clears ⏳ after the wait and accepts the action again', async () => {
    await tap('b1.2.0');
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(BUSY_MS);
    now += BUSY_MS;
    calls = [];
    timers[0].fn();
    await new Promise((r) => setImmediate(r));
    expect(labels(calls[0])[2]).toEqual(['💾 Save']);
    expect(store.get(ID, now)?.busy).toBeUndefined();
    await tap('b1.2.0');
    expect(routed).toHaveLength(2);
  });

  it('leaves a menu alone when the agent replaced it before the wait ended', async () => {
    await tap('b1.2.0');
    await send({ menu: { screens: [{ id: 'done', text: 'Saved.' }] } });
    calls = [];
    now += BUSY_MS;
    timers[0].fn();
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(0);
  });

  it('frees the button at once when the tap could not reach the agent', async () => {
    routeFails = true;
    await tap('b1.2.0');
    expect(store.get(ID, now)?.busy).toBeUndefined();
    expect(labels(calls[calls.length - 1])[2]).toEqual(['💾 Save']);
    routeFails = false;
    await tap('b1.2.0');
    expect(routed).toHaveLength(1);
  });
});

describe('group menus', () => {
  const GROUP = '-100500';
  const inGroup = (fromId: string, over: Partial<Tap> = {}) => ({
    fromId,
    chatId: GROUP,
    threadId: `telegram:${GROUP}`,
    ...over,
  });

  beforeEach(async () => {
    await send({ chatId: GROUP, ownerId: null });
    calls = [];
  });

  it('lets every approved member turn pages and flip toggles on the one shared message', async () => {
    await tap('b0.0.0', inGroup('8001'));
    await tap('b1.0.0', inGroup('8002'));
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toMatchObject({ chat_id: GROUP, message_id: 55 });
    expect(labels(calls[1])[0]).toEqual(['✅ Briefing']);
    expect(store.get(ID, now)).toMatchObject({
      ownerId: null,
      state: { briefing: true },
      view: { screen: 1, page: 0 },
    });
  });

  it('drops a tap by someone who is not an approved member', async () => {
    await tap('b0.0.0', inGroup('6666'));
    await tap('b0.0.0', inGroup('8001'));
    await tap('b1.2.0', inGroup('6666'));
    expect(calls).toHaveLength(1);
    expect(routed).toHaveLength(0);
  });

  it('routes the action tap of each member under their own name, even seconds apart', async () => {
    await tap('b0.0.0', inGroup('8001'));
    await tap('b1.2.0', inGroup('8001', { fromName: 'Dana', callbackId: 'cb-a' }));
    await tap('b1.2.0', inGroup('8002', { fromName: 'Ariel', callbackId: 'cb-b' }));
    expect(routed.map((r) => [r.fromId, r.fromName, r.isGroup, r.id])).toEqual([
      ['8001', 'Dana', true, `${GROUP}:menutap-cb-a`],
      ['8002', 'Ariel', true, `${GROUP}:menutap-cb-b`],
    ]);
  });

  it('still drops a double tap by the same member', async () => {
    await tap('b0.0.0', inGroup('8001'));
    await tap('b1.2.0', inGroup('8001'));
    await tap('b1.2.0', inGroup('8001'));
    expect(routed).toHaveLength(1);
  });

  it('keeps ⏳ until the wait of the latest tap ends', async () => {
    await tap('b0.0.0', inGroup('8001'));
    await tap('b1.2.0', inGroup('8001'));
    now += 5000;
    await tap('b1.2.0', inGroup('8002'));
    now += BUSY_MS - 5000;
    timers[0].fn();
    await new Promise((r) => setImmediate(r));
    expect(store.get(ID, now)?.busy?.by).toBe('8002');
    now += 5000;
    timers[1].fn();
    await new Promise((r) => setImmediate(r));
    expect(store.get(ID, now)?.busy).toBeUndefined();
  });
});

describe('MenuStore', () => {
  it('keeps menus across a restart and writes them readable by the owner only', async () => {
    await send();
    const reopened = new MenuStore(path.join(dir, 'menus'));
    expect(reopened.get(ID, now)?.messageId).toBe(55);
    const mode = fs.statSync(path.join(dir, 'menus', `${ID}.json`)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('ignores a corrupt file instead of failing the tap', async () => {
    await send();
    fs.writeFileSync(path.join(dir, 'menus', `${ID}.json`), '{not json');
    expect(store.get(ID, now)).toBeUndefined();
  });

  it('prunes the oldest menus beyond the cap', async () => {
    await send();
    const base = store.get(ID, now)!;
    for (let i = 0; i < MAX_MENUS + 5; i++) store.put({ ...base, id: `m${String(i).padStart(7, '0')}` });
    store.prune(Date.now());
    expect(fs.readdirSync(path.join(dir, 'menus')).length).toBe(MAX_MENUS);
  });
});

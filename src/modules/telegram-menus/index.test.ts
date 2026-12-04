/**
 * Telegram menus — integration with NanoClaw's registries.
 *
 * Guards the wiring that a direct unit test cannot see: the delivery action is
 * registered under the name the container tool writes, the modules barrel still
 * imports this module, the right bot token is used for the chat's instance, a
 * session can only put a menu where it may already send, and an action tap
 * reaches the router shaped like a typed Telegram message from the tapper.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('os') as typeof import('os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('path') as typeof import('path');
  return { dir: mkdtempSync(join(tmpdir(), 'tg-menus-wiring-')) };
});

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: tmp.dir,
}));

interface Group {
  id: string;
  channel_type: string;
  platform_id: string;
  instance: string;
  is_group: number;
  unknown_sender_policy?: string;
  detached_at?: string | null;
}

const db = vi.hoisted(() => ({
  origin: undefined as Group | undefined,
  ownDestination: undefined as Group | undefined,
  hasDestinationsTable: true,
  byPlatform: undefined as Group | undefined,
  wiring: undefined as { sender_scope: string } | undefined,
  members: [] as string[],
}));
vi.mock('../../db/messaging-groups.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getMessagingGroup: vi.fn(async () => db.origin),
  getMessagingGroupForOwnDestination: vi.fn(async () => db.ownDestination),
  getMessagingGroupByPlatform: vi.fn(async () => db.byPlatform),
  getMessagingGroupAgentByPair: vi.fn(async () => db.wiring),
}));
vi.mock('../permissions/access.js', () => ({
  canAccessAgentGroup: vi.fn(async (userId: string) => ({ allowed: db.members.includes(userId) })),
}));
vi.mock('../../db/connection.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getDb: vi.fn(() => ({})),
  hasTable: vi.fn(async () => db.hasDestinationsTable),
}));

const env = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock('../../env.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readEnvFile: vi.fn((keys: string[]) =>
    Object.fromEntries(keys.filter((k) => env.values[k] !== undefined).map((k) => [k, env.values[k]])),
  ),
}));

const routeInbound = vi.hoisted(() => vi.fn(async (_event: unknown) => undefined));
vi.mock('../../router.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  routeInbound,
}));

const writeSessionMessage = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('../../session-manager.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  writeSessionMessage,
}));

import type { Adapter, ActionEvent } from 'chat';

import { dispatchQuestionAction } from '../../channels/question-render-registry.js';
import { getDeliveryAction } from '../../delivery.js';
import type { Session } from '../../types.js';
import { menusEnabledFor, tokenEnvKey } from './index.js';

const OWNER = 8546;
const session = { id: 'sess-1', agent_group_id: 'ag-trackb', messaging_group_id: 'mg-trackb' } as Session;
const trackb: Group = {
  id: 'mg-trackb',
  channel_type: 'telegram',
  platform_id: `telegram:${OWNER}`,
  instance: 'telegram-trackb',
  is_group: 0,
};

const MENU = {
  screens: [
    {
      id: 'home',
      text: '<b>Home</b>',
      rows: [[{ label: 'Flag', toggle: 'flag' }], [{ label: 'Go', action: 'go' }]],
    },
  ],
};

function row(over: Record<string, unknown> = {}) {
  return {
    action: 'telegram_menu',
    resultId: 'menu-1-aaaa',
    menuId: 'abc123def456',
    channelType: 'telegram',
    platformId: `telegram:${OWNER}`,
    menu: MENU,
    ...over,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

function fetched(): Array<{ url: string; body: Record<string, unknown> }> {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse((init as { body: string }).body) as Record<string, unknown>,
  }));
}

function outcome(): Record<string, unknown> {
  expect(writeSessionMessage).toHaveBeenCalledTimes(1);
  const [, , message] = writeSessionMessage.mock.calls[0] as [string, string, { content: string }];
  return (JSON.parse(message.content) as { outcome: Record<string, unknown> }).outcome;
}

async function deliver(content: Record<string, unknown>, as: Session = session): Promise<void> {
  await getDeliveryAction('telegram_menu')!(content, as);
}

function tapEvent(data: string, over: { from?: number; chat?: number; message?: number } = {}): ActionEvent {
  return {
    actionId: data,
    value: data,
    messageId: 'x',
    threadId: `telegram:${OWNER}`,
    raw: {
      id: 'cbq-1',
      from: { id: over.from ?? OWNER, first_name: 'Dana', last_name: 'Levi', username: 'dana' },
      message: { message_id: over.message ?? 55, chat: { id: over.chat ?? OWNER } },
      data,
    },
  } as unknown as ActionEvent;
}

beforeEach(() => {
  db.origin = trackb;
  db.ownDestination = undefined;
  db.hasDestinationsTable = true;
  db.byPlatform = undefined;
  db.wiring = undefined;
  db.members = [];
  env.values = { TELEGRAM_BOT_TOKEN: 'main-token', TELEGRAM_BOT_TOKEN_TRACKB: 'trackb-token' };
  routeInbound.mockClear();
  writeSessionMessage.mockClear();
  fs.rmSync(path.join(tmp.dir, 'telegram-menus'), { recursive: true, force: true });
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { message_id: 55 } }),
  }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  fs.rmSync(tmp.dir, { recursive: true, force: true });
});

describe('telegram menus wiring', () => {
  it('registers the delivery action under the name the container tool writes', () => {
    expect(getDeliveryAction('telegram_menu')).toBeDefined();
  });

  it('is imported by the modules barrel — without this line nothing registers at runtime', () => {
    const barrel = fs.readFileSync(path.join(process.cwd(), 'src/modules/index.ts'), 'utf8');
    expect(barrel).toContain('./telegram-menus/index.js');
  });

  it('maps an instance to its bot token key', () => {
    expect(tokenEnvKey('telegram')).toBe('TELEGRAM_BOT_TOKEN');
    expect(tokenEnvKey('telegram-trackb')).toBe('TELEGRAM_BOT_TOKEN_TRACKB');
    expect(tokenEnvKey('telegram-gh-bot')).toBe('TELEGRAM_BOT_TOKEN_GH_BOT');
    expect(tokenEnvKey('whatsapp')).toBeNull();
  });

  it('enables every Telegram bot by default and only the listed ones when the switch is set', () => {
    expect(menusEnabledFor('telegram')).toBe(true);
    env.values.TELEGRAM_MENUS_INSTANCES = 'trackb';
    expect(menusEnabledFor('telegram-trackb')).toBe(true);
    expect(menusEnabledFor('telegram')).toBe(false);
    expect(menusEnabledFor('telegram-trip')).toBe(false);
    env.values.TELEGRAM_MENUS_INSTANCES = 'default, telegram-trip';
    expect(menusEnabledFor('telegram')).toBe(true);
    expect(menusEnabledFor('telegram-trip')).toBe(true);
    expect(menusEnabledFor('telegram-trackb')).toBe(false);
  });
});

describe('telegram_menu delivery action', () => {
  it('sends through the bot of the chat the session came from, and reports success to the tool', async () => {
    await deliver(row());
    const calls = fetched();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.telegram.org/bottrackb-token/sendMessage');
    expect(calls[0].body).toMatchObject({ chat_id: String(OWNER), parse_mode: 'HTML', text: '<b>Home</b>' });
    expect(outcome()).toEqual({ ok: true, menuId: 'abc123def456', messageId: 55, replaced: false });

    const [agentGroupId, sessionId, message] = writeSessionMessage.mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect([agentGroupId, sessionId]).toEqual(['ag-trackb', 'sess-1']);
    expect(message).toMatchObject({ id: 'menu-result-menu-1-aaaa', kind: 'system', trigger: false });
    expect(message.content).toContain('"questionId":"menu-1-aaaa"');
  });

  it('uses a destination the agent holds when the session has no chat of its own (a scheduled task)', async () => {
    db.origin = undefined;
    db.ownDestination = trackb;
    await deliver(row(), { ...session, messaging_group_id: null });
    expect(fetched()[0].url).toContain('/bottrackb-token/');
    expect(outcome().ok).toBe(true);
  });

  it.each([
    ['a chat the agent has no destination for', () => void (db.origin = undefined), {}, 'no destination'],
    ['a non-Telegram channel', () => undefined, { channelType: 'whatsapp' }, 'Telegram feature'],
    [
      'a chat the bot was removed from',
      () => void (db.origin = { ...trackb, detached_at: '2026-01-01' }),
      {},
      'removed',
    ],
    [
      'a bot the switch leaves out',
      () => void (env.values.TELEGRAM_MENUS_INSTANCES = 'default'),
      {},
      'not switched on',
    ],
    ['an invalid menu', () => undefined, { menu: { screens: [] } }, 'non-empty'],
  ])('refuses %s without calling Telegram, and tells the tool why', async (_name, arrange, over, reason) => {
    arrange();
    await deliver(row(over));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ ok: false });
    expect(String(outcome().error)).toContain(reason);
  });

  it('reports a missing bot token instead of sending', async () => {
    delete env.values.TELEGRAM_BOT_TOKEN_TRACKB;
    await deliver(row());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(String(outcome().error)).toContain('no bot token');
  });
});

describe('menu taps through the question action hook', () => {
  const adapter = {} as Adapter;

  beforeEach(async () => {
    await deliver(row());
    fetchMock.mockClear();
    writeSessionMessage.mockClear();
  });

  it('leaves other buttons to NanoClaw', async () => {
    expect(await dispatchQuestionAction(tapEvent('ncq:q1:0'), adapter, 'telegram-trackb')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('edits the menu in place on a toggle tap, as the bot that sent it', async () => {
    expect(await dispatchQuestionAction(tapEvent('ncm:abc123def456:1:b0.0.0'), adapter, 'telegram-trackb')).toBe(true);
    const calls = fetched();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.telegram.org/bottrackb-token/editMessageText');
    expect(calls[0].body).toMatchObject({ chat_id: String(OWNER), message_id: 55 });
    expect(routeInbound).not.toHaveBeenCalled();
  });

  it('routes an action tap as a Telegram message from the person who tapped', async () => {
    await dispatchQuestionAction(tapEvent('ncm:abc123def456:1:b0.1.0'), adapter, 'telegram-trackb');
    expect(routeInbound).toHaveBeenCalledTimes(1);
    const event = routeInbound.mock.calls[0][0] as {
      channelType: string;
      instance: string;
      platformId: string;
      threadId: string;
      message: { id: string; kind: string; content: string; isMention: boolean; isGroup: boolean };
    };
    expect(event).toMatchObject({
      channelType: 'telegram',
      instance: 'telegram-trackb',
      platformId: `telegram:${OWNER}`,
      threadId: `telegram:${OWNER}`,
      message: { id: `${OWNER}:menutap-cbq-1`, kind: 'chat-sdk', isMention: true, isGroup: false },
    });
    const content = JSON.parse(event.message.content) as Record<string, unknown>;
    expect(content).toMatchObject({
      senderId: String(OWNER),
      sender: 'Dana Levi',
      author: { userId: String(OWNER), userName: 'dana', fullName: 'Dana Levi', isBot: false },
      menuTap: { action: 'go', label: 'Go' },
    });
    expect(content.text).toContain('[menu tap] Go\naction: go');
  });

  it.each([
    ['someone else', { from: 6666 }],
    ['another chat', { chat: 6666 }],
    ['another message', { message: 56 }],
  ])('claims but drops a menu tap from %s', async (_name, over) => {
    expect(await dispatchQuestionAction(tapEvent('ncm:abc123def456:1:b0.1.0', over), adapter, 'telegram-trackb')).toBe(
      true,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(routeInbound).not.toHaveBeenCalled();
  });

  it('claims but drops a menu tap that arrived on another bot', async () => {
    expect(await dispatchQuestionAction(tapEvent('ncm:abc123def456:1:b0.1.0'), adapter, 'telegram')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(routeInbound).not.toHaveBeenCalled();
  });

  it('claims but drops a menu tap whose callback carries no identity', async () => {
    const bare = { actionId: 'ncm:abc123def456:1:b0.1.0', threadId: 't', raw: {} } as unknown as ActionEvent;
    expect(await dispatchQuestionAction(bare, adapter, 'telegram-trackb')).toBe(true);
    expect(routeInbound).not.toHaveBeenCalled();
  });

  it('does not let a failed Telegram call escape into the adapter', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    await expect(
      dispatchQuestionAction(tapEvent('ncm:abc123def456:1:b0.0.0'), adapter, 'telegram-trackb'),
    ).resolves.toBe(true);
  });
});

describe('menus in a group', () => {
  const adapter = {} as Adapter;
  const GROUP = -100777;
  const group: Group = {
    id: 'mg-group',
    channel_type: 'telegram',
    platform_id: `telegram:${GROUP}`,
    instance: 'telegram-trackb',
    is_group: 1,
    unknown_sender_policy: 'request_approval',
  };
  const groupSession = { ...session, messaging_group_id: 'mg-group' } as Session;
  const groupTap = (token: string, from: number) =>
    dispatchQuestionAction(tapEvent(`ncm:abc123def456:1:${token}`, { from, chat: GROUP }), adapter, 'telegram-trackb');

  beforeEach(async () => {
    db.origin = group;
    db.byPlatform = group;
    db.wiring = { sender_scope: 'all' };
    db.members = ['telegram:8546', 'telegram:9001'];
    await deliver(row({ platformId: `telegram:${GROUP}` }), groupSession);
    expect(outcome().ok).toBe(true);
    fetchMock.mockClear();
    writeSessionMessage.mockClear();
  });

  it('sends a menu to a group chat', async () => {
    await deliver(row({ platformId: `telegram:${GROUP}`, menuId: 'group0000002' }), groupSession);
    expect(fetched()[0].body).toMatchObject({ chat_id: String(GROUP) });
    expect(outcome().ok).toBe(true);
  });

  it('accepts taps from approved members and routes each action under the tapper, marked as a group message', async () => {
    await groupTap('b0.0.0', 9001);
    expect(fetched()).toHaveLength(1);
    await groupTap('b0.1.0', 9001);
    await groupTap('b0.1.0', OWNER);
    const senders = routeInbound.mock.calls.map(([event]) => {
      const e = event as { platformId: string; message: { isGroup: boolean; content: string } };
      return [e.platformId, e.message.isGroup, (JSON.parse(e.message.content) as { senderId: string }).senderId];
    });
    expect(senders).toEqual([
      [`telegram:${GROUP}`, true, '9001'],
      [`telegram:${GROUP}`, true, String(OWNER)],
    ]);
  });

  it('drops a tap from a group participant who is not an approved member', async () => {
    await groupTap('b0.0.0', 6666);
    await groupTap('b0.1.0', 6666);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(routeInbound).not.toHaveBeenCalled();
  });

  it('lets anyone tap when the chat is public, unless the wiring wants known senders', async () => {
    db.byPlatform = { ...group, unknown_sender_policy: 'public' };
    await groupTap('b0.0.0', 6666);
    expect(fetched()).toHaveLength(1);
    db.wiring = { sender_scope: 'known' };
    await groupTap('b0.0.0', 6666);
    expect(fetched()).toHaveLength(1);
  });

  it('drops every tap when the agent is no longer wired to the group', async () => {
    db.wiring = undefined;
    await groupTap('b0.0.0', OWNER);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

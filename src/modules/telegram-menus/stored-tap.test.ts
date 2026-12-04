/**
 * Telegram menus — an action tap, end to end through the real router and the
 * real session store.
 *
 * Other tools read the session's inbound store directly, so the stored row is
 * a contract of its own: an action tap must sit there as a normal chat message
 * from the person who tapped, carrying the tapped button's text, and it must
 * wake the agent. Page turns must leave no row at all.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-test-telegram-menus';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-telegram-menus' };
});

vi.mock('../../env.js', async () => {
  const actual = await vi.importActual<typeof import('../../env.js')>('../../env.js');
  return {
    ...actual,
    readEnvFile: vi.fn((keys: string[]) =>
      Object.fromEntries(keys.filter((k) => k === 'TELEGRAM_BOT_TOKEN_TRACKB').map((k) => [k, 'trackb-token'])),
    ),
  };
});

import type { Adapter, ActionEvent } from 'chat';

import { dispatchQuestionAction } from '../../channels/question-render-registry.js';
import { wakeContainer } from '../../container-runner.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { getDeliveryAction } from '../../delivery.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { addMember } from '../permissions/db/agent-group-members.js';
import { createUser } from '../permissions/db/users.js';
import '../permissions/index.js';
import './index.js';

const OWNER = 8546;
const MENU_ID = 'abc123def456';

const MENU = {
  screens: [
    {
      id: 'decision',
      pages: ['<b>Company shape</b>\nOption 1…', 'Option 2…', 'Option 3…'],
      rows: [
        [
          { label: '1 · Stay software', action: 'answer:company-shape:1' },
          { label: '2 · Add hardware', action: 'answer:company-shape:2' },
        ],
      ],
    },
  ],
};

interface StoredRow {
  id: string;
  kind: string;
  trigger: number;
  platform_id: string;
  channel_type: string;
  content: string;
}

let session: Session;
let fetchMock: ReturnType<typeof vi.fn>;

function chatRows(of: Session = session): StoredRow[] {
  const db = new Database(inboundDbPath(of.agent_group_id, of.id), { readonly: true });
  const rows = db
    .prepare("SELECT * FROM messages_in WHERE kind IN ('chat', 'chat-sdk') ORDER BY seq")
    .all() as StoredRow[];
  db.close();
  return rows;
}

function tap(token: string, from = OWNER): Promise<boolean> {
  const data = `ncm:${MENU_ID}:1:${token}`;
  const event = {
    actionId: data,
    value: data,
    messageId: 'x',
    threadId: `telegram:${OWNER}`,
    raw: {
      id: `cbq-${token}`,
      from: { id: from, first_name: 'Ariel', last_name: 'B', username: 'ariel' },
      message: { message_id: 55, chat: { id: OWNER } },
      data,
    },
  } as unknown as ActionEvent;
  return dispatchQuestionAction(event, {} as Adapter, 'telegram-trackb');
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());

  const now = new Date().toISOString();
  await createAgentGroup({ id: 'ag-1', name: 'Track B', folder: 'track-b', agent_provider: null, created_at: now });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: `telegram:${OWNER}`,
    instance: 'telegram-trackb',
    name: 'Track B (private)',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now,
  });
  await createMessagingGroupAgent({
    id: 'mga-1',
    messaging_group_id: 'mg-1',
    agent_group_id: 'ag-1',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now,
  });
  session = (await resolveSession('ag-1', 'mg-1', null, 'shared')).session;

  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { message_id: 55 } }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(wakeContainer).mockClear();

  await getDeliveryAction('telegram_menu')!(
    { action: 'telegram_menu', menuId: MENU_ID, channelType: 'telegram', platformId: `telegram:${OWNER}`, menu: MENU },
    session,
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('a menu in a real session', () => {
  it('turns pages by editing the message, storing nothing and waking no one', async () => {
    fetchMock.mockClear();
    await tap('p0.1');
    await tap('p0.2');
    const edits = fetchMock.mock.calls.map(([url, init]) => ({
      method: String(url).split('/').pop(),
      text: (JSON.parse((init as { body: string }).body) as { text: string }).text,
    }));
    expect(edits).toEqual([
      { method: 'editMessageText', text: 'Option 2…' },
      { method: 'editMessageText', text: 'Option 3…' },
    ]);
    expect(chatRows()).toHaveLength(0);
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('stores an action tap as a normal chat message from the tapper, carrying the button text, and wakes the agent', async () => {
    await tap('b0.0.1');

    const rows = chatRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: `${OWNER}:menutap-cbq-b0.0.1:ag-1`,
      kind: 'chat-sdk',
      trigger: 1,
      channel_type: 'telegram',
      platform_id: `telegram:${OWNER}`,
    });
    const content = JSON.parse(rows[0].content) as Record<string, unknown>;
    expect(content.senderId).toBe(String(OWNER));
    expect(content.sender).toBe('Ariel B');
    expect(content.author).toMatchObject({ userId: String(OWNER), fullName: 'Ariel B', isBot: false });
    expect(content.text).toBe(
      `[menu tap] 2 · Add hardware\naction: answer:company-shape:2 · menu: ${MENU_ID} · screen: decision`,
    );
    expect(wakeContainer).toHaveBeenCalled();
  });

  it('stores a second tap as its own later row, so a choice and its confirmation are two messages', async () => {
    await tap('b0.0.0');
    await getDeliveryAction('telegram_menu')!(
      {
        action: 'telegram_menu',
        menuId: MENU_ID,
        channelType: 'telegram',
        platformId: `telegram:${OWNER}`,
        menu: {
          screens: [{ id: 'confirm', text: 'Answer with option 1?', rows: [[{ label: '✅ Yes', action: 'confirm' }]] }],
        },
      },
      session,
    );
    const data = `ncm:${MENU_ID}:2:b0.0.0`;
    await dispatchQuestionAction(
      {
        actionId: data,
        threadId: `telegram:${OWNER}`,
        raw: {
          id: 'cbq-yes',
          from: { id: OWNER, first_name: 'Ariel' },
          message: { message_id: 55, chat: { id: OWNER } },
        },
      } as unknown as ActionEvent,
      {} as Adapter,
      'telegram-trackb',
    );

    const texts = chatRows().map((r) => JSON.parse(r.content) as { text: string; senderId: string });
    expect(texts.map((t) => t.text.split('\n')[0])).toEqual(['[menu tap] 1 · Stay software', '[menu tap] ✅ Yes']);
    expect(texts.every((t) => t.senderId === String(OWNER))).toBe(true);
  });

  it('stores nothing for a tap by anyone but the person the menu was sent to', async () => {
    await tap('b0.0.1', 6666);
    expect(chatRows()).toHaveLength(0);
    expect(wakeContainer).not.toHaveBeenCalled();
  });
});

describe('a menu in a real group', () => {
  const GROUP = -100900;
  let groupSession: Session;

  function groupTap(token: string, from: number, callbackId: string): Promise<boolean> {
    const data = `ncm:group0000001:1:${token}`;
    const event = {
      actionId: data,
      threadId: `telegram:${GROUP}`,
      raw: {
        id: callbackId,
        from: { id: from, first_name: `User${from}` },
        message: { message_id: 55, chat: { id: GROUP } },
      },
    } as unknown as ActionEvent;
    return dispatchQuestionAction(event, {} as Adapter, 'telegram-trackb');
  }

  beforeEach(async () => {
    const now = new Date().toISOString();
    await createMessagingGroup({
      id: 'mg-2',
      channel_type: 'telegram',
      platform_id: `telegram:${GROUP}`,
      instance: 'telegram-trackb',
      name: 'Track B (group)',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    await createMessagingGroupAgent({
      id: 'mga-2',
      messaging_group_id: 'mg-2',
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now,
    });
    for (const id of [OWNER, 9001]) {
      await createUser({ id: `telegram:${id}`, kind: 'telegram', display_name: `User${id}`, created_at: now });
      await addMember({ user_id: `telegram:${id}`, agent_group_id: 'ag-1', added_by: null, added_at: now });
    }
    groupSession = (await resolveSession('ag-1', 'mg-2', null, 'shared')).session;
    await getDeliveryAction('telegram_menu')!(
      {
        action: 'telegram_menu',
        menuId: 'group0000001',
        channelType: 'telegram',
        platformId: `telegram:${GROUP}`,
        menu: MENU,
      },
      groupSession,
    );
    fetchMock.mockClear();
    vi.mocked(wakeContainer).mockClear();
  });

  it('stores the action tap of each member as their own message in the group session', async () => {
    await groupTap('b0.0.0', 9001, 'cbq-g1');
    await groupTap('b0.0.1', OWNER, 'cbq-g2');

    const rows = chatRows(groupSession).map((r) => ({
      platform: r.platform_id,
      ...(JSON.parse(r.content) as { senderId: string; text: string }),
    }));
    expect(rows.map((r) => [r.platform, r.senderId, r.text.split('\n')[0]])).toEqual([
      [`telegram:${GROUP}`, '9001', '[menu tap] 1 · Stay software'],
      [`telegram:${GROUP}`, String(OWNER), '[menu tap] 2 · Add hardware'],
    ]);
    expect(wakeContainer).toHaveBeenCalled();
  });

  it('lets a member turn the shared page, and ignores a participant who is not a member', async () => {
    await groupTap('p0.1', 6666, 'cbq-g3');
    await groupTap('b0.0.0', 6666, 'cbq-g4');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(chatRows(groupSession)).toHaveLength(0);

    await groupTap('p0.1', 9001, 'cbq-g5');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(chatRows(groupSession)).toHaveLength(0);
  });
});

/**
 * send_menu — the row the host reads, the mistakes caught before it is
 * written, and what the agent is told about the result.
 *
 * The barrel assertion guards the one reach-in on this side: without that
 * import the tool never registers in a real container.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { initTestSessionDb, closeSessionDb, getInboundDb } from '../mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { menuWait, sendMenu } from './telegram-menu.js';

const MENU = {
  screens: [
    { id: 'home', text: '<b>Home</b>', rows: [[{ label: 'Flag', toggle: 'flag' }], [{ label: 'Go', action: 'go' }]] },
  ],
  state: { flag: true },
};

function seedDestination(name: string, channelType: string, platformId: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES (?, ?, 'channel', ?, ?, NULL)`,
    )
    .run(name, name, channelType, platformId);
}

function rows(): Array<Record<string, unknown>> {
  return getUndeliveredMessages().map((m) => JSON.parse(m.content as string) as Record<string, unknown>);
}

function text(result: Awaited<ReturnType<typeof sendMenu.handler>>): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

/** Answer the tool the way the host does: a pending system row keyed by the result id. */
function answer(resultId: string, outcome: Record<string, unknown>): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 2 FROM messages_in), 'system', datetime('now'), 'pending', ?)`,
    )
    .run(`menu-result-${resultId}`, JSON.stringify({ type: 'menu_result', questionId: resultId, outcome }));
}

beforeEach(() => {
  initTestSessionDb();
  seedDestination('dana', 'telegram', 'telegram:8546');
  seedDestination('tg-group', 'telegram', 'telegram:-100999');
  seedDestination('wa', 'whatsapp', '972500000000@s.whatsapp.net');
  menuWait.totalMs = 0;
  menuWait.stepMs = 5;
});

afterEach(() => {
  closeSessionDb();
});

describe('send_menu', () => {
  it('writes a system row the telegram_menu delivery action can read', async () => {
    const result = await sendMenu.handler({ to: 'dana', ...MENU });
    expect(result.isError).toBeUndefined();
    const [row] = rows();
    expect(row.action).toBe('telegram_menu');
    expect(row.channelType).toBe('telegram');
    expect(row.platformId).toBe('telegram:8546');
    expect(row.menuId).toMatch(/^[a-z0-9]{12}$/);
    expect(row.resultId).toMatch(/^menu-/);
    expect(row.menu).toEqual({ screens: MENU.screens, state: MENU.state });
    expect(text(result)).toContain(String(row.menuId));
  });

  it('accepts a group destination', async () => {
    const result = await sendMenu.handler({ to: 'tg-group', ...MENU });
    expect(result.isError).toBeUndefined();
    expect(rows()[0].platformId).toBe('telegram:-100999');
  });

  it('reuses the menu id when replacing, so the host edits that message', async () => {
    await sendMenu.handler({ to: 'dana', ...MENU, replace: 'abc123def456' });
    expect(rows()[0].menuId).toBe('abc123def456');
  });

  it.each([
    ['an unknown destination', { to: 'nobody', ...MENU }, 'Unknown destination'],
    ['another channel', { to: 'wa', ...MENU }, 'Telegram feature'],
    ['an invalid menu', { to: 'dana', screens: [{ id: 'a', text: '<p>x</p>' }] }, 'not valid Telegram HTML'],
    ['a bad replace id', { to: 'dana', ...MENU, replace: '../x' }, 'replace must be a menu id'],
  ])('refuses %s in the tool, where the agent can still act on it', async (_name, args, reason) => {
    const result = await sendMenu.handler(args);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(reason);
    expect(rows()).toHaveLength(0);
  });

  it('says the menu is only queued when the host has not answered in time', async () => {
    const result = await sendMenu.handler({ to: 'dana', ...MENU });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('not confirmed');
  });

  it('passes on the host result: sent, updated in place, or refused with the reason', async () => {
    menuWait.totalMs = 2000;
    const run = async (outcome: Record<string, unknown>, args: Record<string, unknown> = {}) => {
      const pending = sendMenu.handler({ to: 'dana', ...MENU, ...args });
      await new Promise((r) => setTimeout(r, 20));
      const sent = rows();
      answer(String(sent[sent.length - 1].resultId), outcome);
      return pending;
    };

    const sent = await run({ ok: true, replaced: false });
    expect(text(sent)).toContain('Menu sent to "dana"');

    const replaced = await run({ ok: true, replaced: true }, { replace: 'abc123def456' });
    expect(text(replaced)).toBe('Menu abc123def456 updated in place in "dana".');

    const refused = await run({ ok: false, error: "Telegram refused the menu: can't parse entities" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("can't parse entities");
  });

  it('is imported by the MCP tools barrel — without this line the tool never registers', () => {
    const barrel = fs.readFileSync(path.join(import.meta.dir, 'index.ts'), 'utf8');
    expect(barrel).toContain('./telegram-menu.js');
  });
});

/**
 * Telegram menus — where a live menu is kept between taps.
 *
 * One small JSON file per menu under `data/telegram-menus/`, so a tap rewrites
 * only its own menu and nothing needs a database migration. Menus survive a
 * host restart and expire a week after their last use.
 */
import fs from 'fs';
import path from 'path';

import { isMenuId, type MenuDef, type MenuState, type MenuView } from './menu.js';

export const MENU_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_MENUS = 300;

export interface MenuRecord {
  id: string;
  /** Bumped on every in-place replace, so buttons of the old content go dead. */
  version: number;
  /** Adapter instance (bot) that sent the menu. */
  instance: string;
  chatId: string;
  messageId: number;
  /** Telegram user id of the only person whose taps count, or null for a group menu open to every approved member. */
  ownerId: string | null;
  agentGroupId: string;
  def: MenuDef;
  state: MenuState;
  view: MenuView;
  /** An action tap that is waiting for the agent; repeat action taps are dropped until then. */
  busy?: { token: string; until: number; by: string };
  createdAt: number;
  updatedAt: number;
}

function isRecordShape(v: unknown): v is MenuRecord {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    isMenuId(r.id) &&
    typeof r.version === 'number' &&
    typeof r.instance === 'string' &&
    typeof r.chatId === 'string' &&
    typeof r.messageId === 'number' &&
    (typeof r.ownerId === 'string' || r.ownerId === null) &&
    typeof r.agentGroupId === 'string' &&
    typeof r.def === 'object' &&
    typeof r.state === 'object' &&
    typeof r.view === 'object' &&
    typeof r.updatedAt === 'number'
  );
}

export class MenuStore {
  constructor(private readonly dir: string) {}

  private file(id: string): string {
    // The id is checked against a strict pattern before it becomes a file name.
    if (!isMenuId(id)) throw new Error(`invalid menu id: ${id}`);
    return path.join(this.dir, `${id}.json`);
  }

  get(id: string, now: number): MenuRecord | undefined {
    if (!isMenuId(id)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) return undefined;
      throw err;
    }
    if (!isRecordShape(parsed) || parsed.id !== id) return undefined;
    if (now - parsed.updatedAt > MENU_TTL_MS) {
      this.delete(id);
      return undefined;
    }
    return parsed;
  }

  put(record: MenuRecord): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(record.id);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  delete(id: string): void {
    if (!isMenuId(id)) return;
    fs.rmSync(this.file(id), { force: true });
  }

  /** Drop expired menus, then the oldest ones beyond the cap. */
  prune(now: number): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.json'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const live: Array<{ file: string; mtime: number }> = [];
    for (const name of names) {
      const file = path.join(this.dir, name);
      const mtime = fs.statSync(file).mtimeMs;
      if (now - mtime > MENU_TTL_MS) fs.rmSync(file, { force: true });
      else live.push({ file, mtime });
    }
    live.sort((a, b) => b.mtime - a.mtime);
    for (const { file } of live.slice(MAX_MENUS)) fs.rmSync(file, { force: true });
  }
}

/**
 * Telegram menus — sending a menu and answering its taps.
 *
 * Everything that touches the outside world comes in through `MenuDeps`, so
 * this file runs unchanged inside NanoClaw (index.ts wires it to the
 * registries) and in the standalone demo against a test bot.
 *
 * A tap is trusted only as far as Telegram vouches for it: the user id, chat
 * and message come from Telegram's callback, never from the button's own data,
 * and each must match what was stored when the menu was sent.
 */
import {
  applyTap,
  carryState,
  clampView,
  describeState,
  isMenuId,
  MenuError,
  parseCallback,
  parseMenu,
  renderMenu,
  startView,
  CALLBACK_PREFIX,
  type MenuDef,
  type MenuState,
  type MenuView,
} from './menu.js';
import type { MenuRecord, MenuStore } from './store.js';

/** How long an action button shows ⏳ and drops repeat action taps. */
export const BUSY_MS = 20_000;

export interface TelegramResult {
  ok: boolean;
  status: number;
  description?: string;
  result?: unknown;
}

export interface RoutedTap {
  instance: string;
  chatId: string;
  threadId: string;
  /** Unique per tap, so a redelivered callback cannot be stored twice. */
  id: string;
  fromId: string;
  fromName: string;
  fromUserName?: string;
  text: string;
  timestamp: string;
  /** True for a tap in a group chat. */
  isGroup: boolean;
  menuTap: { menuId: string; action: string; label: string; screen: string; state: MenuState };
}

export interface MenuDeps {
  store: MenuStore;
  /** One Bot API call as the given bot. Rejects only when the request itself failed. */
  api(instance: string, method: string, body: Record<string, unknown>): Promise<TelegramResult>;
  /** Hand an action tap to the agent as a message from the person who tapped. */
  route(tap: RoutedTap): Promise<void>;
  /** Whether this person may use a group menu, which has no single owner. */
  mayTap(record: MenuRecord, fromId: string): Promise<boolean>;
  now(): number;
  log: {
    info(msg: string, data?: Record<string, unknown>): void;
    warn(msg: string, data?: Record<string, unknown>): void;
  };
  schedule(fn: () => void, ms: number): void;
}

export interface SendRequest {
  menuId: string;
  instance: string;
  chatId: string;
  /** Telegram user id of the one person who may tap, or null for a group menu that every approved member may tap. */
  ownerId: string | null;
  agentGroupId: string;
  /** The menu as the agent wrote it. */
  menu: unknown;
}

export type SendOutcome =
  { ok: true; menuId: string; messageId: number; replaced: boolean } | { ok: false; error: string };

export interface Tap {
  instance: string;
  data: string;
  callbackId: string;
  fromId: string;
  fromName: string;
  fromUserName?: string;
  chatId: string;
  messageId: number;
  threadId: string;
}

/** Telegram failures worth another try; everything else is the menu's own fault. */
function isTransient(res: TelegramResult): boolean {
  return res.status === 429 || res.status >= 500;
}

function messageGone(res: TelegramResult): boolean {
  return /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(res.description ?? '');
}

function notModified(res: TelegramResult): boolean {
  return /message is not modified/i.test(res.description ?? '');
}

export class MenuService {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: MenuDeps) {}

  /** One menu is changed by one caller at a time: two quick taps must not both read the old state. */
  private locked<T>(menuId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(menuId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.catch(() => undefined);
    this.locks.set(menuId, settled);
    void settled.then(() => {
      if (this.locks.get(menuId) === settled) this.locks.delete(menuId);
    });
    return run;
  }

  private messageBody(record: MenuRecord): Record<string, unknown> {
    const now = this.deps.now();
    const busyToken = record.busy && now < record.busy.until ? record.busy.token : undefined;
    const { text, keyboard } = renderMenu(record.def, record.state, record.view, {
      menuId: record.id,
      version: record.version,
      busyToken,
    });
    return {
      chat_id: record.chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard },
    };
  }

  private edit(record: MenuRecord): Promise<TelegramResult> {
    return this.deps.api(record.instance, 'editMessageText', {
      ...this.messageBody(record),
      message_id: record.messageId,
    });
  }

  /**
   * Send a new menu, or replace one in place when `menuId` names a menu this
   * agent already has in this chat. Throws only on a failure worth retrying.
   */
  sendMenu(req: SendRequest): Promise<SendOutcome> {
    if (!isMenuId(req.menuId)) return Promise.resolve({ ok: false, error: 'invalid menu id' });
    return this.locked(req.menuId, () => this.sendMenuLocked(req));
  }

  private async sendMenuLocked(req: SendRequest): Promise<SendOutcome> {
    let def: MenuDef;
    try {
      def = parseMenu(req.menu);
    } catch (err) {
      if (err instanceof MenuError) return { ok: false, error: err.message };
      throw err;
    }
    const now = this.deps.now();
    const raw = req.menu as { state?: unknown; start?: unknown };
    const existing = this.deps.store.get(req.menuId, now);
    if (
      existing &&
      (existing.agentGroupId !== req.agentGroupId ||
        existing.instance !== req.instance ||
        existing.chatId !== req.chatId)
    ) {
      return { ok: false, error: 'that menu id belongs to another chat' };
    }

    let state = def.state;
    let view: MenuView = startView(def);
    if (existing) {
      const explicit = typeof raw.state === 'object' && raw.state !== null ? Object.keys(raw.state) : [];
      state = carryState(def, explicit, existing.state);
      if (raw.start === undefined) {
        // Same screen as before when it still exists, so a refresh does not throw the person back to the start.
        const shown = clampView(existing.def, existing.view);
        const same = def.screens.findIndex((s) => s.id === existing.def.screens[shown.screen].id);
        if (same >= 0) view = clampView(def, { screen: same, page: shown.page });
      }
    }

    const record: MenuRecord = {
      id: req.menuId,
      version: existing ? existing.version + 1 : 1,
      instance: req.instance,
      chatId: req.chatId,
      messageId: existing?.messageId ?? 0,
      ownerId: req.ownerId,
      agentGroupId: req.agentGroupId,
      def,
      state,
      view,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      const res = await this.edit(record);
      if (res.ok || notModified(res)) {
        this.deps.store.put(record);
        return { ok: true, menuId: record.id, messageId: record.messageId, replaced: true };
      }
      if (isTransient(res)) throw new Error(`Telegram editMessageText failed: ${res.status} ${res.description ?? ''}`);
      if (!messageGone(res)) return { ok: false, error: `Telegram refused the menu: ${res.description ?? res.status}` };
      // The old message was deleted: fall through and send the menu afresh.
    }

    const body = this.messageBody(record);
    if ((body.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length === 0) delete body.reply_markup;
    const res = await this.deps.api(req.instance, 'sendMessage', body);
    if (!res.ok) {
      if (isTransient(res)) throw new Error(`Telegram sendMessage failed: ${res.status} ${res.description ?? ''}`);
      return { ok: false, error: `Telegram refused the menu: ${res.description ?? res.status}` };
    }
    const messageId = (res.result as { message_id?: unknown } | undefined)?.message_id;
    if (typeof messageId !== 'number') return { ok: false, error: 'Telegram returned no message id' };
    record.messageId = messageId;
    this.deps.store.prune(now);
    this.deps.store.put(record);
    this.deps.log.info('Telegram menu sent', { menuId: record.id, instance: record.instance });
    return { ok: true, menuId: record.id, messageId, replaced: false };
  }

  /**
   * Handle one button tap. Returns false only when the tap is not a menu tap
   * at all; a menu tap that fails a check is still ours and is dropped here.
   */
  async handleTap(tap: Tap): Promise<boolean> {
    if (!tap.data.startsWith(CALLBACK_PREFIX)) return false;
    const parsed = parseCallback(tap.data);
    if (!parsed) return true;
    await this.locked(parsed.menuId, () => this.handleTapLocked(tap, parsed));
    return true;
  }

  private async handleTapLocked(tap: Tap, parsed: { menuId: string; version: number; token: string }): Promise<void> {
    const { store, log } = this.deps;
    const now = this.deps.now();
    const record = store.get(parsed.menuId, now);
    if (!record) {
      // Expired or unknown: take the dead buttons off the message the tap came from.
      await this.deps.api(tap.instance, 'editMessageReplyMarkup', {
        chat_id: tap.chatId,
        message_id: tap.messageId,
        reply_markup: { inline_keyboard: [] },
      });
      return;
    }
    if (record.instance !== tap.instance || record.chatId !== tap.chatId || record.messageId !== tap.messageId) {
      log.warn('Telegram menu tap from the wrong message — dropped', { menuId: record.id, instance: tap.instance });
      return;
    }
    const allowed =
      record.ownerId === null ? await this.deps.mayTap(record, tap.fromId) : record.ownerId === tap.fromId;
    if (!allowed) {
      log.warn('Telegram menu tap by someone who may not use it — dropped', { menuId: record.id, from: tap.fromId });
      return;
    }
    if (record.version !== parsed.version) return;

    const result = applyTap(record.def, record.state, record.view, parsed.token);
    if (result.kind === 'ignore') return;

    if (result.kind === 'render') {
      const next: MenuRecord = { ...record, state: result.state, view: result.view, updatedAt: now };
      if (next.busy && now >= next.busy.until) delete next.busy;
      await this.editAndSave(next);
      return;
    }

    // A repeat by the same person is a double tap; in a group, someone else's tap is their own answer.
    if (record.busy && now < record.busy.until && record.busy.by === tap.fromId) return;
    const until = now + BUSY_MS;
    const waiting: MenuRecord = { ...record, busy: { token: result.token, until, by: tap.fromId }, updatedAt: now };
    store.put(waiting);
    // Best effort: a failed ⏳ must not stop the tap from reaching the agent.
    await this.edit(waiting).catch(() => undefined);
    void this.deps
      .api(record.instance, 'sendChatAction', { chat_id: record.chatId, action: 'typing' })
      .catch(() => undefined);
    this.deps.schedule(() => void this.clearBusy(record.id, waiting.version, until), BUSY_MS);

    const shown = clampView(record.def, record.view);
    const screenId = record.def.screens[shown.screen].id;
    const lines = [`[menu tap] ${result.label}`, `action: ${result.action} · menu: ${record.id} · screen: ${screenId}`];
    if (Object.keys(record.state).length > 0) lines.push(`state: ${describeState(record.state)}`);
    try {
      await this.deps.route({
        instance: record.instance,
        chatId: record.chatId,
        threadId: tap.threadId,
        id: `${record.chatId}:menutap-${tap.callbackId}`,
        fromId: tap.fromId,
        fromName: tap.fromName,
        fromUserName: tap.fromUserName,
        text: lines.join('\n'),
        timestamp: new Date(now).toISOString(),
        isGroup: record.ownerId === null,
        menuTap: {
          menuId: record.id,
          action: result.action,
          label: result.label,
          screen: screenId,
          state: record.state,
        },
      });
      log.info('Telegram menu action routed to the agent', { menuId: record.id, action: result.action });
      // eslint-disable-next-line no-catch-all/no-catch-all -- whatever stopped the routing, the person must get the button back
    } catch (err) {
      // The agent never heard the tap: free the button so it can be tapped again.
      log.warn('Telegram menu action could not be routed', { menuId: record.id, err: String(err) });
      const freed: MenuRecord = { ...waiting };
      delete freed.busy;
      await this.editAndSave(freed);
    }
  }

  private async editAndSave(record: MenuRecord): Promise<void> {
    const res = await this.edit(record);
    if (res.ok || notModified(res)) {
      this.deps.store.put(record);
    } else if (messageGone(res)) {
      this.deps.store.delete(record.id);
    } else {
      this.deps.log.warn('Telegram menu edit failed', {
        menuId: record.id,
        status: res.status,
        description: res.description,
      });
    }
  }

  /** Take the ⏳ off when the agent has not replaced the menu in the meantime. */
  private clearBusy(menuId: string, version: number, until: number): Promise<void> {
    return this.locked(menuId, async () => {
      const record = this.deps.store.get(menuId, this.deps.now());
      if (!record || record.version !== version || record.busy?.until !== until) return;
      const freed: MenuRecord = { ...record };
      delete freed.busy;
      await this.editAndSave(freed);
    }).catch((err: unknown) => {
      this.deps.log.warn('Telegram menu busy mark could not be cleared', { menuId, err: String(err) });
    });
  }
}

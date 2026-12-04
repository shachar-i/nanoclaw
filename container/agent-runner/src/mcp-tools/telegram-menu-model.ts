/**
 * Telegram menus — the menu model. Pure: no I/O, no imports.
 *
 * A menu is one Telegram message that is edited in place. It has screens; a
 * screen has one or more pages of HTML text and rows of buttons. Page turns,
 * screen changes, toggles and choices are resolved here from the stored
 * definition, with no agent turn. Only an `action` button reaches the agent.
 *
 * The same file is installed on both sides: the container tool validates with
 * it so the agent gets its mistakes back at once, and the host validates again
 * because it does not trust what the container wrote.
 */

export const CALLBACK_PREFIX = 'ncm:';

export const LIMITS = {
  screens: 24,
  pagesPerScreen: 40,
  rowsPerScreen: 12,
  buttonsPerRow: 8,
  buttonsPerScreen: 60,
  labelChars: 64,
  textChars: 4096,
  actionChars: 128,
  valueChars: 64,
  copyChars: 256,
  stateKeys: 32,
  definitionBytes: 60_000,
  /** Telegram's hard cap on callback_data. */
  callbackBytes: 64,
};

export type MenuValue = boolean | string;
export type MenuState = Record<string, MenuValue>;

export type MenuButton =
  | { kind: 'goto'; label: string; goto: string }
  | { kind: 'toggle'; label: string; key: string }
  | { kind: 'choice'; label: string; key: string; value: string }
  | { kind: 'action'; label: string; action: string }
  | { kind: 'url'; label: string; url: string }
  | { kind: 'copy'; label: string; copy: string };

export interface MenuScreen {
  id: string;
  pages: string[];
  rows: MenuButton[][];
}

export interface MenuDef {
  screens: MenuScreen[];
  state: MenuState;
  start: string;
}

export interface MenuView {
  screen: number;
  page: number;
}

/** A menu the agent described wrongly. The message is written for the agent. */
export class MenuError extends Error {}

const NAME_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const MENU_ID_RE = /^[a-z0-9]{6,16}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ── Telegram HTML ──

const STYLE_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'span', 'tg-spoiler']);
const ENTITY_TAGS = new Set(['a', 'tg-emoji', 'tg-time', 'code', 'pre']);
const NAMED_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"' };
const TAG_RE = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^<>]*?)?)(\/?)>/;
const ATTR_RE = /([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of src.matchAll(ATTR_RE)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
}

function visibleLength(text: string): number {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, name: string) =>
    name.startsWith('#') ? '.' : (NAMED_ENTITIES[name] ?? whole),
  ).length;
}

/**
 * Check text against Telegram's HTML style (Bot API "HTML style"). Telegram
 * rejects the whole message on any of these, so they are caught before sending.
 */
export function lintHtml(html: string): { issues: string[]; length: number } {
  const issues: string[] = [];
  const stack: string[] = [];
  let length = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    const text = html.slice(i, lt === -1 ? html.length : lt);
    if (text.includes('>')) issues.push("unescaped '>' in text (write &gt;)");
    length += visibleLength(text);
    if (lt === -1) break;
    const m = TAG_RE.exec(html.slice(lt));
    if (!m) {
      issues.push(`unescaped '<' at offset ${lt} (write &lt;)`);
      length += 1;
      i = lt + 1;
      continue;
    }
    i = lt + m[0].length;
    const tag = m[2].toLowerCase();
    const allowed = STYLE_TAGS.has(tag) || ENTITY_TAGS.has(tag) || tag === 'blockquote';
    if (m[4]) {
      issues.push(`self-closing <${tag}/> is not supported`);
      continue;
    }
    if (m[1]) {
      if (!allowed) continue;
      if (stack[stack.length - 1] !== tag) {
        issues.push(`</${tag}> does not match the open <${stack[stack.length - 1] ?? '-'}> (tags must nest)`);
        if (stack.includes(tag)) while (stack.pop() !== tag);
      } else {
        stack.pop();
      }
      continue;
    }
    if (!allowed) {
      issues.push(`unsupported tag <${tag}> (no <br>, <p> or <div>; use a newline for a line break)`);
      continue;
    }
    const attrs = parseAttrs(m[3]);
    const top = stack[stack.length - 1];
    const codeInPre = tag === 'code' && top === 'pre';
    if (stack.some((t) => t === 'code' || t === 'pre') && !codeInPre) {
      if (!STYLE_TAGS.has(tag)) issues.push(`<${tag}> inside code or pre (no formatting is allowed there)`);
    } else if (ENTITY_TAGS.has(tag) && !codeInPre) {
      const outer = stack.filter((t) => ENTITY_TAGS.has(t));
      if (outer.length > 0) issues.push(`<${tag}> nested inside <${outer[outer.length - 1]}>`);
    }
    if (tag === 'span' && attrs.class !== 'tg-spoiler') issues.push('<span> only supports class="tg-spoiler"');
    if (tag === 'a' && !attrs.href) issues.push('<a> without href');
    if (tag === 'tg-emoji' && !attrs['emoji-id']) issues.push('<tg-emoji> without emoji-id');
    if (tag === 'tg-time' && !/^[0-9]+$/.test(attrs.unix ?? '')) issues.push('<tg-time> needs a numeric unix=');
    if (tag === 'code' && 'class' in attrs && !attrs.class.startsWith('language-')) {
      issues.push('<code> only supports class="language-x"');
    }
    if (tag === 'blockquote' && Object.keys(attrs).some((a) => a !== 'expandable')) {
      issues.push('<blockquote> only supports the expandable attribute');
    }
    stack.push(tag);
  }
  for (const t of stack) issues.push(`unclosed <${t}>`);
  const bare = html.replace(/<[^<>]*>/g, '');
  if (bare.trim().length === 0) issues.push('empty text');
  if (length > LIMITS.textChars) issues.push(`too long: ${length} characters (limit ${LIMITS.textChars})`);
  return { issues, length };
}

// ── Parsing what the agent wrote ──

function parseLabel(raw: unknown, where: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) throw new MenuError(`${where}: label is required`);
  if (raw.includes('\n')) throw new MenuError(`${where}: a label is one line`);
  if (raw.length > LIMITS.labelChars) {
    throw new MenuError(`${where}: label is ${raw.length} characters (limit ${LIMITS.labelChars})`);
  }
  return raw;
}

function parseName(raw: unknown, where: string, what: string): string {
  if (typeof raw !== 'string' || !NAME_RE.test(raw)) {
    throw new MenuError(`${where}: ${what} must be 1-32 characters of letters, digits, "_", "." or "-"`);
  }
  return raw;
}

const BUTTON_KINDS = ['goto', 'toggle', 'choice', 'action', 'url', 'copy'] as const;

function parseButton(raw: unknown, where: string): MenuButton {
  if (!isRecord(raw)) throw new MenuError(`${where}: a button is an object with a label`);
  const label = parseLabel(raw.label, where);
  const kinds = BUTTON_KINDS.filter((k) => raw[k] !== undefined);
  if (kinds.length !== 1) {
    throw new MenuError(`${where}: a button needs exactly one of ${BUTTON_KINDS.join(', ')}`);
  }
  const kind = kinds[0];
  const value = raw[kind];
  if (typeof value !== 'string' || value.length === 0) throw new MenuError(`${where}: ${kind} must be a string`);
  switch (kind) {
    case 'goto':
      return { kind, label, goto: parseName(value, where, 'goto') };
    case 'toggle':
      return { kind, label, key: parseName(value, where, 'toggle') };
    case 'choice': {
      const v = raw.value;
      if (typeof v !== 'string' || v.length === 0 || v.length > LIMITS.valueChars || v.includes('\n')) {
        throw new MenuError(
          `${where}: a choice button needs value, one line of at most ${LIMITS.valueChars} characters`,
        );
      }
      return { kind, label, key: parseName(value, where, 'choice'), value: v };
    }
    case 'action':
      if (value.length > LIMITS.actionChars || value.includes('\n')) {
        throw new MenuError(`${where}: action is one line of at most ${LIMITS.actionChars} characters`);
      }
      return { kind, label, action: value };
    case 'url':
      if (!/^(https?|tg):\/\/\S+$/.test(value))
        throw new MenuError(`${where}: url must start with https://, http:// or tg://`);
      return { kind, label, url: value };
    case 'copy':
      if (value.length > LIMITS.copyChars) {
        throw new MenuError(`${where}: copy text is ${value.length} characters (limit ${LIMITS.copyChars})`);
      }
      return { kind, label, copy: value };
  }
}

function parsePage(raw: unknown, where: string): string {
  if (typeof raw !== 'string') throw new MenuError(`${where}: text must be a string`);
  const { issues } = lintHtml(raw);
  if (issues.length > 0) throw new MenuError(`${where}: not valid Telegram HTML: ${issues.slice(0, 3).join('; ')}`);
  return raw;
}

function parseScreen(raw: unknown, where: string): MenuScreen {
  if (!isRecord(raw)) throw new MenuError(`${where}: a screen is an object`);
  const id = parseName(raw.id, where, 'id');
  const hasText = raw.text !== undefined;
  const hasPages = raw.pages !== undefined;
  if (hasText === hasPages) throw new MenuError(`${where}: give either text (one page) or pages (a list), not both`);
  let pages: string[];
  if (hasPages) {
    if (!Array.isArray(raw.pages) || raw.pages.length === 0)
      throw new MenuError(`${where}: pages must be a non-empty list`);
    if (raw.pages.length > LIMITS.pagesPerScreen) {
      throw new MenuError(`${where}: ${raw.pages.length} pages (limit ${LIMITS.pagesPerScreen})`);
    }
    pages = raw.pages.map((p, i) => parsePage(p, `${where}.pages[${i}]`));
  } else {
    pages = [parsePage(raw.text, `${where}.text`)];
  }
  const rawRows = raw.rows ?? [];
  if (!Array.isArray(rawRows)) throw new MenuError(`${where}: rows must be a list of rows of buttons`);
  const maxRows = LIMITS.rowsPerScreen - (pages.length > 1 ? 1 : 0);
  if (rawRows.length > maxRows) throw new MenuError(`${where}: ${rawRows.length} rows (limit ${maxRows})`);
  const rows = rawRows.map((row, r) => {
    const cells: unknown[] = Array.isArray(row) ? row : [row];
    if (cells.length === 0) throw new MenuError(`${where}.rows[${r}]: a row needs at least one button`);
    if (cells.length > LIMITS.buttonsPerRow) {
      throw new MenuError(`${where}.rows[${r}]: ${cells.length} buttons (limit ${LIMITS.buttonsPerRow})`);
    }
    return cells.map((b, c) => parseButton(b, `${where}.rows[${r}][${c}]`));
  });
  const count = rows.reduce((n, row) => n + row.length, 0);
  if (count > LIMITS.buttonsPerScreen)
    throw new MenuError(`${where}: ${count} buttons (limit ${LIMITS.buttonsPerScreen})`);
  return { id, pages, rows };
}

function stateShape(screens: MenuScreen[]): { toggles: Set<string>; choices: Map<string, Set<string>> } {
  const toggles = new Set<string>();
  const choices = new Map<string, Set<string>>();
  for (const b of screens.flatMap((s) => s.rows.flat())) {
    if (b.kind === 'toggle') toggles.add(b.key);
    if (b.kind === 'choice') choices.set(b.key, (choices.get(b.key) ?? new Set<string>()).add(b.value));
  }
  return { toggles, choices };
}

/** Validate a menu the agent described and return its normalized form. Throws MenuError. */
export function parseMenu(raw: unknown): MenuDef {
  if (!isRecord(raw)) throw new MenuError('the menu must be an object with screens');
  if (!Array.isArray(raw.screens) || raw.screens.length === 0) throw new MenuError('screens must be a non-empty list');
  if (raw.screens.length > LIMITS.screens)
    throw new MenuError(`${raw.screens.length} screens (limit ${LIMITS.screens})`);
  const screens = raw.screens.map((s, i) => parseScreen(s, `screens[${i}]`));

  const ids = new Set<string>();
  for (const s of screens) {
    if (ids.has(s.id)) throw new MenuError(`two screens share the id "${s.id}"`);
    ids.add(s.id);
  }

  for (const b of screens.flatMap((s) => s.rows.flat())) {
    if (b.kind === 'goto' && !ids.has(b.goto))
      throw new MenuError(`button "${b.label}" goes to an unknown screen "${b.goto}"`);
  }
  const { toggles, choices } = stateShape(screens);
  for (const key of toggles) {
    if (choices.has(key)) throw new MenuError(`"${key}" is used both as a toggle and as a choice`);
  }

  const rawState = raw.state ?? {};
  if (!isRecord(rawState)) throw new MenuError('state must be an object');
  const state: MenuState = {};
  for (const [key, value] of Object.entries(rawState)) {
    parseName(key, 'state', `key "${key}"`);
    if (toggles.has(key)) {
      if (typeof value !== 'boolean')
        throw new MenuError(`state.${key} belongs to a toggle, so it must be true or false`);
    } else if (choices.has(key)) {
      if (typeof value !== 'string' || !choices.get(key)!.has(value)) {
        throw new MenuError(`state.${key} must be one of its choice values: ${[...choices.get(key)!].join(', ')}`);
      }
    } else if (typeof value === 'string') {
      if (value.length > LIMITS.valueChars || value.includes('\n')) {
        throw new MenuError(`state.${key} must be one line of at most ${LIMITS.valueChars} characters`);
      }
    } else if (typeof value !== 'boolean') {
      throw new MenuError(`state.${key} must be true, false or a string`);
    }
    state[key] = value as MenuValue;
  }
  for (const key of toggles) state[key] ??= false;
  if (Object.keys(state).length > LIMITS.stateKeys)
    throw new MenuError(`too many state keys (limit ${LIMITS.stateKeys})`);

  const start = raw.start === undefined ? screens[0].id : raw.start;
  if (typeof start !== 'string' || !ids.has(start))
    throw new MenuError(`start names an unknown screen "${String(start)}"`);

  const def: MenuDef = { screens, state, start };
  const bytes = new TextEncoder().encode(JSON.stringify(def)).length;
  if (bytes > LIMITS.definitionBytes)
    throw new MenuError(`the menu is too large (${bytes} bytes, limit ${LIMITS.definitionBytes})`);
  return def;
}

// ── Rendering ──

export type TelegramButton =
  | { text: string; callback_data: string }
  | { text: string; url: string }
  | { text: string; copy_text: { text: string } };

export interface Rendered {
  text: string;
  keyboard: TelegramButton[][];
}

export interface RenderContext {
  menuId: string;
  version: number;
  /** Token of the action button that is waiting for the agent, if any. */
  busyToken?: string;
}

export function isMenuId(id: unknown): id is string {
  return typeof id === 'string' && MENU_ID_RE.test(id);
}

function callback(ctx: RenderContext, token: string): string {
  return `${CALLBACK_PREFIX}${ctx.menuId}:${ctx.version.toString(36)}:${token}`;
}

export function parseCallback(data: string): { menuId: string; version: number; token: string } | null {
  if (!data.startsWith(CALLBACK_PREFIX)) return null;
  const [menuId, version, token, ...rest] = data.slice(CALLBACK_PREFIX.length).split(':');
  if (rest.length > 0 || !isMenuId(menuId) || !version || !token || !/^[0-9a-z]+$/.test(version)) return null;
  return { menuId, version: parseInt(version, 36), token };
}

/** Clamp a stored view to the definition, so a stale view can never index out of range. */
export function clampView(def: MenuDef, view: MenuView): MenuView {
  const screen =
    Number.isInteger(view.screen) && view.screen >= 0 && view.screen < def.screens.length ? view.screen : 0;
  const pages = def.screens[screen].pages.length;
  const page = Number.isInteger(view.page) && view.page >= 0 && view.page < pages ? view.page : 0;
  return { screen, page };
}

export function startView(def: MenuDef): MenuView {
  return {
    screen: Math.max(
      0,
      def.screens.findIndex((s) => s.id === def.start),
    ),
    page: 0,
  };
}

function buttonText(b: MenuButton, state: MenuState): string {
  if (b.kind === 'toggle') return `${state[b.key] === true ? '✅' : '⬜'} ${b.label}`;
  if (b.kind === 'choice') return state[b.key] === b.value ? `● ${b.label}` : b.label;
  return b.label;
}

export function renderMenu(def: MenuDef, state: MenuState, rawView: MenuView, ctx: RenderContext): Rendered {
  const view = clampView(def, rawView);
  const screen = def.screens[view.screen];
  const keyboard: TelegramButton[][] = [];
  const last = screen.pages.length - 1;
  if (last > 0) {
    const nav = (text: string, page: number): TelegramButton =>
      page < 0 || page > last
        ? { text: '·', callback_data: callback(ctx, 'n') }
        : { text, callback_data: callback(ctx, `p${view.screen}.${page}`) };
    keyboard.push([
      nav('◀', view.page - 1),
      { text: `${view.page + 1} / ${last + 1}`, callback_data: callback(ctx, 'n') },
      nav('▶', view.page + 1),
    ]);
  }
  screen.rows.forEach((row, r) => {
    keyboard.push(
      row.map((b, c): TelegramButton => {
        if (b.kind === 'url') return { text: b.label, url: b.url };
        if (b.kind === 'copy') return { text: b.label, copy_text: { text: b.copy } };
        const token = `b${view.screen}.${r}.${c}`;
        const text = ctx.busyToken === token ? `⏳ ${b.label}` : buttonText(b, state);
        return { text, callback_data: callback(ctx, token) };
      }),
    );
  });
  return { text: screen.pages[view.page], keyboard };
}

// ── Taps ──

export type TapResult =
  | { kind: 'ignore' }
  | { kind: 'render'; state: MenuState; view: MenuView }
  | { kind: 'action'; action: string; label: string; token: string };

/**
 * Resolve one tap against the definition. A token that does not name a button
 * on the screen now showing is ignored: a tap can only do what the visible
 * message offers.
 */
export function applyTap(def: MenuDef, state: MenuState, rawView: MenuView, token: string): TapResult {
  const view = clampView(def, rawView);
  const screen = def.screens[view.screen];

  const page = /^p(\d+)\.(\d+)$/.exec(token);
  if (page) {
    const target = Number(page[2]);
    if (Number(page[1]) !== view.screen || target >= screen.pages.length || target === view.page)
      return { kind: 'ignore' };
    return { kind: 'render', state, view: { screen: view.screen, page: target } };
  }

  const button = /^b(\d+)\.(\d+)\.(\d+)$/.exec(token);
  if (!button || Number(button[1]) !== view.screen) return { kind: 'ignore' };
  const b = screen.rows[Number(button[2])]?.[Number(button[3])];
  if (!b) return { kind: 'ignore' };
  switch (b.kind) {
    case 'goto': {
      const target = def.screens.findIndex((s) => s.id === b.goto);
      if (target < 0 || target === view.screen) return { kind: 'ignore' };
      return { kind: 'render', state, view: { screen: target, page: 0 } };
    }
    case 'toggle':
      return { kind: 'render', state: { ...state, [b.key]: state[b.key] !== true }, view };
    case 'choice':
      if (state[b.key] === b.value) return { kind: 'ignore' };
      return { kind: 'render', state: { ...state, [b.key]: b.value }, view };
    case 'action':
      return { kind: 'action', action: b.action, label: b.label, token };
    default:
      return { kind: 'ignore' };
  }
}

/** One line for the agent: every state value, in a stable order. */
export function describeState(state: MenuState): string {
  const keys = Object.keys(state).sort();
  if (keys.length === 0) return '(none)';
  return keys.map((k) => `${k}=${state[k] === true ? 'on' : state[k] === false ? 'off' : state[k]}`).join(', ');
}

/**
 * State carried over when a menu is replaced in place: values the agent gave
 * in the new definition win, and what the person already set survives where
 * the new definition still has a toggle or choice for it.
 */
export function carryState(next: MenuDef, explicitKeys: string[], previous: MenuState): MenuState {
  const { toggles, choices } = stateShape(next.screens);
  const state: MenuState = { ...next.state };
  for (const [key, value] of Object.entries(previous)) {
    if (explicitKeys.includes(key)) continue;
    if (toggles.has(key) && typeof value === 'boolean') state[key] = value;
    else if (typeof value === 'string' && choices.get(key)?.has(value)) state[key] = value;
  }
  return state;
}

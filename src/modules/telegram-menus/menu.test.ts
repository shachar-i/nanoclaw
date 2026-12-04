/**
 * Telegram menus — the pure model: what the agent may describe, what Telegram
 * is sent, and what one tap does.
 */
import { describe, expect, it } from 'vitest';

import {
  applyTap,
  carryState,
  describeState,
  lintHtml,
  LIMITS,
  MenuError,
  parseCallback,
  parseMenu,
  renderMenu,
  startView,
  type TelegramButton,
} from './menu.js';

const RAW = {
  screens: [
    {
      id: 'home',
      text: '<b>Home</b>',
      rows: [
        [
          { label: 'Pages', goto: 'pages' },
          { label: 'Settings', goto: 'settings' },
        ],
        [
          { label: 'Docs', url: 'https://example.com/docs' },
          { label: 'Copy', copy: 'CODE-1' },
        ],
      ],
    },
    { id: 'pages', pages: ['one', 'two', 'three'], rows: [[{ label: 'Home', goto: 'home' }]] },
    {
      id: 'settings',
      text: 'Settings',
      rows: [
        [{ label: 'Briefing', toggle: 'briefing' }],
        [
          { label: 'EN', choice: 'lang', value: 'en' },
          { label: 'HE', choice: 'lang', value: 'he' },
        ],
        [{ label: 'Save', action: 'save_settings' }],
      ],
    },
  ],
  state: { lang: 'en', item: 'decisions/B/x' },
};

const ctx = { menuId: 'abc123def456', version: 1 };

function data(b: TelegramButton): string {
  return 'callback_data' in b ? b.callback_data : '';
}

describe('parseMenu', () => {
  it('normalizes a valid menu, defaulting toggles to off and the start to the first screen', () => {
    const def = parseMenu(RAW);
    expect(def.start).toBe('home');
    expect(def.state).toEqual({ lang: 'en', item: 'decisions/B/x', briefing: false });
    expect(def.screens[1].pages).toHaveLength(3);
    expect(def.screens[0].pages).toEqual(['<b>Home</b>']);
  });

  it.each([
    ['no screens', { screens: [] }, 'non-empty'],
    [
      'two kinds on one button',
      { screens: [{ id: 'a', text: 'x', rows: [[{ label: 'L', goto: 'a', action: 'y' }]] }] },
      'exactly one',
    ],
    ['unknown goto', { screens: [{ id: 'a', text: 'x', rows: [[{ label: 'L', goto: 'nope' }]] }] }, 'unknown screen'],
    [
      'duplicate ids',
      {
        screens: [
          { id: 'a', text: 'x' },
          { id: 'a', text: 'y' },
        ],
      },
      'share the id',
    ],
    ['text and pages together', { screens: [{ id: 'a', text: 'x', pages: ['y'] }] }, 'either text'],
    ['bad HTML', { screens: [{ id: 'a', text: 'line<br>line' }] }, 'not valid Telegram HTML'],
    ['unescaped angle bracket', { screens: [{ id: 'a', text: 'a < b' }] }, 'not valid Telegram HTML'],
    ['unclosed tag', { screens: [{ id: 'a', text: '<b>bold' }] }, 'unclosed'],
    [
      'label too long',
      { screens: [{ id: 'a', text: 'x', rows: [[{ label: 'L'.repeat(65), action: 'y' }]] }] },
      'label is 65',
    ],
    [
      'javascript url',
      { screens: [{ id: 'a', text: 'x', rows: [[{ label: 'L', url: 'javascript:alert(1)' }]] }] },
      'url must start',
    ],
    [
      'choice without value',
      { screens: [{ id: 'a', text: 'x', rows: [[{ label: 'L', choice: 'k' }]] }] },
      'needs value',
    ],
    [
      'state not among choices',
      { screens: [{ id: 'a', text: 'x', rows: [[{ label: 'L', choice: 'k', value: 'v' }]] }], state: { k: 'other' } },
      'one of its choice values',
    ],
    [
      'toggle state not boolean',
      { screens: [{ id: 'a', text: 'x', rows: [[{ label: 'L', toggle: 'k' }]] }], state: { k: 'yes' } },
      'true or false',
    ],
    ['unknown start', { screens: [{ id: 'a', text: 'x' }], start: 'b' }, 'unknown screen'],
    [
      'nine buttons in a row',
      {
        screens: [
          { id: 'a', text: 'x', rows: [Array.from({ length: 9 }, (_, i) => ({ label: `${i}`, action: `a${i}` }))] },
        ],
      },
      'limit 8',
    ],
  ])('rejects %s with a reason the agent can act on', (_name, raw, reason) => {
    expect(() => parseMenu(raw)).toThrow(MenuError);
    expect(() => parseMenu(raw)).toThrow(reason);
  });

  it('rejects a key used as both a toggle and a choice', () => {
    const raw = {
      screens: [
        {
          id: 'a',
          text: 'x',
          rows: [
            [
              { label: 'T', toggle: 'k' },
              { label: 'C', choice: 'k', value: 'v' },
            ],
          ],
        },
      ],
    };
    expect(() => parseMenu(raw)).toThrow('both as a toggle and as a choice');
  });
});

describe('lintHtml', () => {
  it('accepts the formatting Telegram supports, including a folded quote and a spoiler', () => {
    const html =
      '<b>b</b> <i>i</i> <u>u</u> <s>s</s> <code>c</code> <a href="https://e.com">l</a> ' +
      '<span class="tg-spoiler">s</span><blockquote expandable>long\ndetail</blockquote><pre><code class="language-js">x &lt; y</code></pre>';
    expect(lintHtml(html).issues).toEqual([]);
  });

  it('counts entities as one character and enforces the 4096 limit on visible text', () => {
    expect(lintHtml('&lt;&amp;&#65;').length).toBe(3);
    expect(lintHtml(`<b>${'x'.repeat(LIMITS.textChars)}</b>`).issues).toEqual([]);
    expect(lintHtml('x'.repeat(LIMITS.textChars + 1)).issues[0]).toContain('too long');
  });

  it.each([
    ['<p>x</p>', 'unsupported tag <p>'],
    ['<b><i>x</b></i>', 'does not match'],
    ['<a>x</a>', '<a> without href'],
    ['<span>x</span>', 'tg-spoiler'],
    ['<code><a href="https://e.com">x</a></code>', 'inside code or pre'],
    ['<a href="https://e.com"><code>x</code></a>', 'nested inside <a>'],
    ['x > y', "unescaped '>'"],
    ['<b></b>', 'empty text'],
  ])('flags %s', (html, reason) => {
    expect(lintHtml(html).issues.join('; ')).toContain(reason);
  });
});

describe('renderMenu', () => {
  const def = parseMenu(RAW);

  it('renders callback buttons under the 64-byte cap, and link and copy buttons without callbacks', () => {
    const { text, keyboard } = renderMenu(def, def.state, startView(def), ctx);
    expect(text).toBe('<b>Home</b>');
    expect(data(keyboard[0][0])).toBe('ncm:abc123def456:1:b0.0.0');
    expect(keyboard[1][0]).toEqual({ text: 'Docs', url: 'https://example.com/docs' });
    expect(keyboard[1][1]).toEqual({ text: 'Copy', copy_text: { text: 'CODE-1' } });
    for (const b of keyboard.flat()) expect(Buffer.byteLength(data(b))).toBeLessThanOrEqual(LIMITS.callbackBytes);
  });

  it('adds a pager row to a multi-page screen, with dead ends at the first and last page', () => {
    const first = renderMenu(def, def.state, { screen: 1, page: 0 }, ctx).keyboard[0];
    expect(first.map((b) => b.text)).toEqual(['·', '1 / 3', '▶']);
    expect(data(first[0])).toBe('ncm:abc123def456:1:n');
    expect(data(first[2])).toBe('ncm:abc123def456:1:p1.1');
    const last = renderMenu(def, def.state, { screen: 1, page: 2 }, ctx).keyboard[0];
    expect(last.map((b) => b.text)).toEqual(['◀', '3 / 3', '·']);
  });

  it('shows toggle and choice state in the labels, and ⏳ on a waiting action', () => {
    const state = { ...def.state, briefing: true };
    const rows = renderMenu(def, state, { screen: 2, page: 0 }, { ...ctx, busyToken: 'b2.2.0' }).keyboard;
    expect(rows[0][0].text).toBe('✅ Briefing');
    expect(rows[1].map((b) => b.text)).toEqual(['● EN', 'HE']);
    expect(rows[2][0].text).toBe('⏳ Save');
    expect(renderMenu(def, def.state, { screen: 2, page: 0 }, ctx).keyboard[0][0].text).toBe('⬜ Briefing');
  });

  it('falls back to the first screen for a view that is out of range', () => {
    expect(renderMenu(def, def.state, { screen: 99, page: 99 }, ctx).text).toBe('<b>Home</b>');
  });
});

describe('applyTap', () => {
  const def = parseMenu(RAW);
  const home = { screen: 0, page: 0 };
  const settings = { screen: 2, page: 0 };

  it('changes screen on goto and page on a pager tap', () => {
    expect(applyTap(def, def.state, home, 'b0.0.0')).toEqual({
      kind: 'render',
      state: def.state,
      view: { screen: 1, page: 0 },
    });
    expect(applyTap(def, def.state, { screen: 1, page: 0 }, 'p1.1')).toEqual({
      kind: 'render',
      state: def.state,
      view: { screen: 1, page: 1 },
    });
  });

  it('flips a toggle and sets a choice without touching other state', () => {
    const toggled = applyTap(def, def.state, settings, 'b2.0.0');
    expect(toggled).toMatchObject({ kind: 'render', state: { briefing: true, lang: 'en', item: 'decisions/B/x' } });
    const chosen = applyTap(def, def.state, settings, 'b2.1.1');
    expect(chosen).toMatchObject({ kind: 'render', state: { lang: 'he' } });
  });

  it('returns the action and the label for an action button', () => {
    expect(applyTap(def, def.state, settings, 'b2.2.0')).toEqual({
      kind: 'action',
      action: 'save_settings',
      label: 'Save',
      token: 'b2.2.0',
    });
  });

  it.each([
    ['a button of a screen that is not showing', 'b2.2.0'],
    ['a button that does not exist', 'b0.9.9'],
    ['a page of another screen', 'p1.1'],
    ['the no-op filler', 'n'],
    ['a link button position', 'b0.1.0'],
    ['garbage', '../../etc'],
  ])('ignores %s', (_name, token) => {
    expect(applyTap(def, def.state, home, token)).toEqual({ kind: 'ignore' });
  });

  it('ignores a tap that would change nothing: the current page, the selected choice', () => {
    expect(applyTap(def, def.state, { screen: 1, page: 1 }, 'p1.1')).toEqual({ kind: 'ignore' });
    expect(applyTap(def, def.state, settings, 'b2.1.0')).toEqual({ kind: 'ignore' });
  });
});

describe('helpers', () => {
  it('parses only well-formed menu callbacks', () => {
    expect(parseCallback('ncm:abc123def456:a:b0.1.2')).toEqual({
      menuId: 'abc123def456',
      version: 10,
      token: 'b0.1.2',
    });
    expect(parseCallback('ncq:abc123def456:1:b0')).toBeNull();
    expect(parseCallback('ncm:../x:1:b0')).toBeNull();
    expect(parseCallback('ncm:abc123def456:1:b0:extra')).toBeNull();
    expect(parseCallback('ncm:abc123def456')).toBeNull();
  });

  it('describes state in a stable order', () => {
    expect(describeState({ lang: 'en', briefing: true, weekend: false })).toBe('briefing=on, lang=en, weekend=off');
    expect(describeState({})).toBe('(none)');
  });

  it('carries what the person set into a replaced menu, unless the agent set it again', () => {
    const def = parseMenu(RAW);
    const previous = { briefing: true, lang: 'he', gone: 'x' };
    expect(carryState(def, [], previous)).toEqual({ briefing: true, lang: 'he', item: 'decisions/B/x' });
    expect(carryState(def, ['lang'], previous)).toEqual({ briefing: true, lang: 'en', item: 'decisions/B/x' });
    expect(carryState(def, [], { lang: 'fr' })).toMatchObject({ lang: 'en' });
  });
});

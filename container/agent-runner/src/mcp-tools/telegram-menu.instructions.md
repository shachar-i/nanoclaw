## Telegram menus (`send_menu`)

In a Telegram chat you can send one message with buttons that updates in place. Use it when the person will browse, flip settings or pick from several things. For a single one-off question, `ask_user_question` is still simpler.

You describe the whole menu in one `send_menu` call and end your turn. The host then runs it:

- **Handled without you, instantly:** page turns (◀ ▶), `goto` (another screen), `toggle` (✅/⬜) and `choice` (● one of several).
- **Reaches you:** only a button with `action`. The tap arrives as a normal message from the person:

  ```
  [menu tap] 💾 Save
  action: save_settings · menu: 3f9a1c0b77de · screen: settings
  state: briefing=on, lang=en, weekend=off
  ```

  The first line is the label they tapped. `state` holds every toggle and choice as it stood at that moment, plus any extra keys you put in `state`. The host has already checked who tapped: in a private chat only the person the menu was sent to, in a group only approved members.

After an action tap the button shows ⏳ for a few seconds. Answer with a normal message, or call `send_menu` again with `replace: "<menu id>"` to change the same message in place: a confirmation screen with Yes and Back buttons, a result, or a final text with no buttons (which closes the menu).

### In a group

A group menu is one message that everybody shares:

- Any approved member can tap it. Each action tap arrives as a message from the person who tapped, so read the sender, not just the action.
- Pages, toggles and choices are the same for everyone: when one person turns the page, it turns for all. Use toggles and choices in a group only for settings the group shares.
- Several people can tap the same action button, one after another. Each tap is its own message.
- `replace` changes the message for the whole group. To answer one person, send a normal message and leave the menu as it is.

### Shape

```json
{
  "to": "<destination>",
  "screens": [
    { "id": "home", "text": "<b>Settings</b>\nPick a section.",
      "rows": [[{ "label": "🔔 Alerts", "goto": "alerts" }, { "label": "📖 Help", "goto": "help" }]] },
    { "id": "help", "pages": ["Page one…", "Page two…"],
      "rows": [[{ "label": "🏠 Menu", "goto": "home" }]] },
    { "id": "alerts", "text": "Choose what you get.",
      "rows": [
        [{ "label": "Morning briefing", "toggle": "briefing" }],
        [{ "label": "EN", "choice": "lang", "value": "en" }, { "label": "HE", "choice": "lang", "value": "he" }],
        [{ "label": "💾 Save", "action": "save_settings" }, { "label": "🏠 Menu", "goto": "home" }]
      ] }
  ],
  "state": { "briefing": true, "lang": "en" }
}
```

### Rules

- Text is Telegram HTML: `<b> <i> <u> <s> <code> <pre> <a href> <blockquote>` and `<blockquote expandable>` for long detail that starts folded. No `<br>` or `<p>`; use a newline. Escape `<`, `>` and `&` in plain text as `&lt;` `&gt;` `&amp;`. Each page holds at most 4096 characters.
- Labels are one line, at most 64 characters; long labels are cut off on phones, so number the options in the text and keep labels short.
- At most 8 buttons in a row. `url` opens a link and `copy` copies text; neither reaches you.
- An action id is yours to choose (up to 128 characters, one line). Make it say what to do and to what, for example `answer:company-shape:2`.
- Do not react to or quote a `[menu tap]` message: it is not a real Telegram message, so a reaction to it fails.
- Menus stop working a week after their last use, and their buttons are then removed on the next tap.
- If the tool returns an error, the menu was not shown. Fix what it names and call it again.

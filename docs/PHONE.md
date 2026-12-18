# The Phone Layout

How tmuxy lays itself out on a phone, upright and held sideways, and what a
finger does there. The state is the `phone` slice of the app machine and the
size actor ([STATE-MANAGEMENT-ACTORS.md](STATE-MANAGEMENT-ACTORS.md)); the
E2E suites are `tests/12-touch*.test.js` ([TESTS-E2E.md](TESTS-E2E.md)).

```
 upright                          held sideways
+--------------------------+     +-----------------------------------+
| tabs          + [Menu]   |     | tabs                    + [Menu]  |
+--------------------------+     +--------+----------------+--------+
| panes (80 x 24)          |     | tree   | panes (80 x 24)| side   |
| tmux status line         |     | or menu| status line    | pane   |
|                          |     |        |                |        |
|                          |     +--------+----------------+--------+
| keys 6 x 2               |     | keys 12 x 1                       |
+--------------------------+
```

## Layout

On a phone (`(pointer: coarse), (max-width: 600px)`, or the `phoneLayout` config override a story uses) the size actor sends `SET_PHONE_LAYOUT` and ordinary viewport reports request an 80 × 24 window. The overview fits the actual window into that budget; a native tmux viewer may be keeping it wider. The pane container has 4px of padding on each side so its outer borders stay on screen. `SET_CHAR_SIZE` carries the measured cell from `infra/dom/phoneLayout.ts`, and `App.tsx` scopes the fitted font to the terminal so the chrome keeps its size.

### Larger type with real line wrapping

In the web app, double-tap the main terminal to switch between phone width and desktop width. The same choices are available as **Menu → Use phone width** and **Use desktop width**. Phone width sizes the current terminal tab for larger cells. This makes the actual tmux window narrower so shell output wraps, rather than magnifying a wide picture. The request fits as many whole terminal rows as the space under the tabs and above the phone keys allows, measured without the software keyboard. The choice follows a deliberate session switch in the same page: the old connection gives back its window, and the new session's confirmed tab is sized once. Ordinary viewport reports are unchanged, background tabs retain their sizing policy, and an explicitly fixed or manually sized window is protected.

Double-tap the terminal in the larger, wrapped view, or tap **Use desktop width**, to give up phone sizing and turn off the choice for later session switches. On an attached computer, press **prefix F8** in the same window if you use the tmuxy bindings. With your own bindings, open tmux's command prompt (normally **prefix :**) in that window and enter `tmuxy-desktop-width`, an alias installed by the tmuxy essentials. If no native terminal is attached, normal browser sizing resumes (the phone's 80 × 24 overview when it is the only client). Browser disconnects and graceful server shutdown release the phone's claim automatically. If the server is forcibly stopped and no monitor for that window survives, use the native shortcut or alias to recover the window's sizing policy. On the same session, typing, scrolling, ordinary reconnects and native handback do not make a fresh claim.

The larger view remains a working terminal. To see earlier shell output, drag down with one finger (move the view toward older rows), then scroll the history in either direction. Scrolling to the bottom or typing returns to the live prompt. You can keep the larger type throughout. Full-screen programs handle their own scrolling. For a close-up without changing tmux’s window size, choose **Menu → Zoom terminal (2×)**, beside the width choices. It doubles the picture rather than wrapping lines; drag sideways to see the rest, or choose **Reset terminal zoom** to return. The browser still handles the two-finger pinch.

### The tab strip

The strip (`components/phone/PhoneTabStrip.tsx`) uses the desktop's tabs and tab buttons (`StatusBar.tsx`'s `TabStripActions`), including paging when they outgrow the strip and **+** to create a tab. The rightmost button is **Menu**. To reach the overview, choose **Menu → Tab → Show All Tabs**. To switch sessions, choose **Menu → Session → List**; it opens the same picker as tapping the session name on the status line. On a phone, the list opens without bringing up the software keyboard. Tap **Filter sessions** to search. A tap on a tab selects it; the tree lists the same tabs and a slide on the terminal switches them too. Tab names are 11px in a 30px strip, inset 4px like the grid. A finger does not hover: tab previews and button tooltips wait for a mouse or keyboard focus, and the strip's hover colours only apply under `(hover: hover)`.

### The keys

The key row (`components/phone/KeyRow.tsx`: the area `phone.keys` of the layout, by default twelve `core.phone.key.*` items in two rows of six, edge to edge, each key 32px tall in the chrome's 14px type and the whole width a tap target, on the terminal's own background (the theme's `--term-background`, black in the default theme) with no background of its own, and pressed (under the finger, or latched) in the theme's accent with its terminal background as the text — esc, tab, ctrl and shift, whose latches go through `infra/dom/keyLatch.ts` for the next key from the row or the phone keyboard; the prefix key, which presses the bindings' prefix as one chord and is drawn latched while the prefix is armed, a second tap cancelling it; the ⌨ key, the one thing that puts the phone's keyboard up or away, and held, the compose sheet (below); then the arrows, which repeat while held and hand over to the arrow a finger slides onto (`components/phone/keyRepeat.ts`), **⏎** for a new line in multiline editors such as Codex, and the mic, which listens until the speaker pauses and types what it heard into the pane as the phone keyboard would, through the browser's speech recognition (`infra/dictation.ts`); a second tap stops it early, and a microphone the site may not use, a missing one or a browser with no recogniser says so in a notice). `ui.toml` and View > Customize… hide, reorder and add keys ([CUSTOMIZATION.md](CUSTOMIZATION.md)): a key is an `action` item, the row's own keys run the `core.keys.*` actions, and a `user.*` key runs any action, as a bar's button does; the row stays in rows of six, every key a row high, and an empty area draws no row. The built-in **⏎** key sends Alt+Enter; the program in the pane decides what that chord does. The native or physical Enter key still sends ordinary Return.

Tap **Shift**, then any arrow to send the same key as on a physical keyboard.
One tap applies to the next key; two taps lock it until you tap Shift again.
The former Alt slot is now Shift; **Alt** is still available in the Phone keys
area of View > Customize….

### The compose sheet

Typing directly sends ordinary keys as they arrive. If a phone keyboard confirms an English word that it already sent letter by letter, tmuxy forwards just the new separator. The compose sheet is the place to edit or replace draft text before sending it to a terminal.

Held for a hold's time (`HOLD_MS`, as a hold on the terminal), ⌨ opens the compose sheet (`components/phone/ComposeSheet.tsx`) over the whole screen, sized to what the phone keyboard leaves (`--app-top`, `--app-height`). Its bar says where Send goes, `Send to pane %N - <program>` (tmux's `pane_current_command`, not the pane's title), with × at its right end. It is a real textarea in 17px type, which a phone does not zoom into, with the keyboard's autocorrect, suggestions and autocomplete on: the hidden input the terminal types through turns them off, as a terminal must, and the keyboard actor leaves a form control alone. The sheet opens as the hold is reached; its text box takes the focus on the release, since a phone puts its keyboard up only for a focus inside a touch. Send, at the bottom right just above the keyboard, pastes all of it into the active pane at once (`TmuxOp.PasteText`, a bracketed paste where the program asked for one, so a shell runs none of the lines by itself) and closes the sheet. Dragging its bar down past a quarter of its height, or flicking it (`domain/sheetSwipe.ts`), closes it without sending, and so does the same slide on the text box while its text is at the top, as a phone's own sheets go (a finger that rested first is selecting text, and one on text scrolled down scrolls it), as × and Escape do; what was written stays as the draft until it is sent. Nothing on the sheet scrolls but the text box, and that only once the text outgrows it: a slide anywhere else, or on a text box whose text fits, is stopped, so the page does not bounce under the finger (`components/phone/useSheetScroll.ts`).

### The menu panel

Upright, **Menu** opens a panel below the button at the top right. The panel overlays the terminal without changing its size, so it remains reachable with **Use phone width** enabled. Its content scrolls when it needs more room, and the panel stops above the key row and software keyboard. Tap **Menu** again or tap the exposed terminal outside the panel to hide it. The key row stays usable while the panel is open, including when the side pane has focus. The panel starts closed on page load.

The panel (`components/phone/PhoneBottomView.tsx`) still draws the `phone.bottom` layout area: Menu, Tree, and Side pane by default. Opening it selects Menu, or the first available view if the layout hides Menu. Pick a tab or swipe sideways to switch views. Submenus open as pages in Menu (`components/phone/PhoneMenu.tsx`). The layout can hide or reorder views and add a `list` panel (`components/SidebarList.tsx`). When the link is slow, the tabs also show its round-trip time. The side pane (`components/phone/PhoneDock.tsx`) is the desktop's pinned right-column terminal, the same `sidebar-right` window, created on first use and sized to its visible area (`SET_PHONE_DOCK_SIZE` writes `@tmuxy-sidebar-cols`/`-rows`).

### Held sideways

Held sideways (`SET_PHONE_LAYOUT`'s `landscape`, read from the app body's size with the keyboard down), the terminal sits under the same tab strip, between the tree on the left and the side pane on the right. **Menu** swaps the app menu into the tree's place; closing it brings the tree back. The side pane stays visible. The grid cell fits 24 rows, the status line and the single row of keys (`phoneLandscapeCell`, `PHONE_LANDSCAPE_KEYS`); an empty `phone.keys` reserves no space. Each side column keeps at least `PHONE_SIDE_MIN`.

## Touch

A tap on the main terminal while the menu is open dismisses the menu without changing the keyboard. A deliberate double tap still switches the terminal's width.

What one finger does on the terminal is `components/terminal/usePaneTouch.ts` over the pure `components/phone/touchGesture.ts`: a tap focuses the pane, and an open keyboard follows it, while a tap on the pane that already has the keyboard puts the keyboard up or away, as the key row's ⌨ does (a double tap undoes its first tap's toggle). The menu’s local picture zoom scales the pane container and status line inside a scrolling viewport. A finger pans that picture; a sideways slide begun at its outward edge still switches tabs (`slidesPastEdge`). A hold selects the word under the finger in copy mode (`COPY_MODE_WORD_SELECT`, kept as a `pendingWordSelection` until the row loads) and dragging on extends it, with Copy and Cancel over the pane (`components/terminal/TouchSelectionBar.tsx`). A mostly-sideways slide is the desktop's two-finger tab slide (`GESTURE_SWIPE`, the same `gestures` slice). The dock's pane is drawn by the phone too but is not the tab grid, so a slide on it switches nothing. Two fingers are the browser's: a second finger ends whatever the first began, and the pinch zooms the page.

In a mouse-tracking terminal app, a vertical drag scrolls the part of the app where the finger first touched, just as a mouse wheel scrolls the part under the pointer. See [MOUSE.md](MOUSE.md).

## Installed as an app

The page is installable as a standalone app (`public/manifest.webmanifest`, the icons beside it and the meta tags in `index.html`); installed, `standalone.css` keeps the phone layout clear of the status bar and home indicator, and held sideways of the notch: the root's top inset puts the tab strip under the status bar's band, never beneath it. A phone's browser tints its own bars from the page: `theme-color` follows the theme's window colour (`infra/themeManager.ts`), and in a browser the body and the phone's fixed root paint that colour opaque, which is what Safari reads (a translucent one read as white). Installed, the status bar sits above the page (`default`, not `black-translucent`: under a status bar drawn over the page iOS 26 blurs the top edge whatever covers it); the phone's fixed, painted root is the box at that edge, and the root gives the home indicator only its real safe-area inset, without an overlay on the bottom keys (`standalone.css`); an app installed under the old status bar still gets its missing height back (`standaloneShortfall` in `components/phone/usePhoneViewport.ts`).

Install from the HTTPS URL. The manifest link uses the current site's credentials: with HTTP Basic auth, the browser can read the installation metadata once the user has signed in, without making the manifest or terminal routes public.

## The status line

The status line under the terminal is the desktop's — the hints at the left, the host beside the session at the right — in the same small type, 80% of the terminal's font at the phone's cell, on a row just tall enough for it, so the line written for 80 columns fits the screen's.

An application such as Codex (also launched by OMX) draws its own footer in the terminal grid. **Use phone width** gives that program fewer actual columns, so the footer can shorten text before the browser ever sees it. Use Codex's `/statusline` to move the model and context ahead of long paths and titles, and show the project name ahead of the full working-directory path. This does not change the size or behavior of the terminal text above it.

## The keyboard

The app follows the browser's visible area when the phone keyboard opens (`components/phone/usePhoneViewport.ts`). The Menu button and key row stay above the keyboard, and the terminal scrolls to keep the input in view, including with **Use phone width**. The type and requested shared window size stay the same, including in a browser that also resizes the layout viewport. The bottom keys remain visible and tappable with or without the keyboard. When the keyboard is up, the toolbar meets the visible boundary. When it is down, the root leaves only the real home-indicator inset, painted as part of the app rather than as a strip over the keys.

Centered dialogs, including profile forms opened from the menu, use that same visible area. Their inputs stay at least 16 px to avoid iOS zooming the page on focus. A tap inside a dialog or the compose sheet belongs to that surface, and text stays in its field until the user submits it.

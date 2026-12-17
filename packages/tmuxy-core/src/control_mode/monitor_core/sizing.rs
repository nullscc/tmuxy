//! Size a tab to the watching native terminals first, or to the tmuxy
//! viewport when nobody is watching it in a native terminal. Docked sidebars
//! and floats keep their own geometry.

use super::viewport_lease::ViewportLeases;
use super::*;
use tracing::warn;

/// A native terminal's SIGWINCH does not produce a window-layout event while
/// tmuxy's window-size is manual. Query through the active link, with at most
/// one such query outstanding so a slow tmux does not accumulate work.
const NATIVE_SIZE_INTERVAL: Duration = Duration::from_secs(1);
// `W` runs in each list-clients row's session, so windows linked across
// sessions have the same ID here. Match tmux's aggressive-resize rule:
// those windows use only terminals with that window currently selected.
const NATIVE_SIZES_COMMAND: &str = concat!(
    "list-clients -f '#{?client_control_mode,0,1}' -F '",
    "#{W:#{?#{||:#{window_active},#{==:#{aggressive-resize},0}},#{window_id} ,}}",
    "|#{client_width}|#{client_height}|#{client_flags}'",
);

pub(super) struct NativeSizes {
    pub(super) next_poll: Option<Instant>,
    pub(super) leases: ViewportLeases,
    /// `None` until the first reply: until then a browser must not resize an
    /// existing window based on an assumption that nobody else is watching.
    windows: Option<HashSet<WindowId>>,
}

struct WindowSize {
    id: WindowId,
    size: (u32, u32),
    viewport: bool,
}

fn native_windows(listing: &str) -> HashSet<WindowId> {
    let mut windows = HashSet::new();
    for line in listing.lines() {
        let [linked, cols, rows, flags] = line.split('|').collect::<Vec<_>>()[..] else {
            continue;
        };
        if flags
            .split(',')
            .any(|flag| matches!(flag, "control-mode" | "ignore-size" | "suspended"))
        {
            continue;
        }
        let (Ok(cols), Ok(rows)) = (cols.parse::<u32>(), rows.parse::<u32>()) else {
            continue;
        };
        if cols == 0 || rows == 0 {
            continue;
        }
        windows.extend(
            linked
                .split_whitespace()
                .filter_map(|id| id.parse::<WindowId>().ok()),
        );
    }
    windows
}

/// `resizew` sets `window-size manual` with the new dimensions.
pub(super) fn resize_command(window_id: &WindowId, (cols, rows): (u32, u32)) -> String {
    format!("resizew -t {window_id} -x {cols} -y {rows}")
}

/// Bounds a size tmux will not take, which would otherwise be a `resizew` on
/// every control-mode report for the session's life.
pub(super) const MAX_RESIZE_ATTEMPTS: u8 = 3;

/// `actual` is what tmux reports the window's grid to be (`None` before any
/// pane of it has been seen), `asked` the size last requested, how many times
/// running, and how many `list-panes` had been sent when it was last asked;
/// `reports` is how many of them tmux has answered now. tmux's report is the
/// authority, because a `resizew` can be dropped.
///
/// An ask is judged by the answer to a list sent after it: tmux reports
/// nothing in the first steps of an attach, and counting steps spent the
/// whole budget before the first report, leaving a phone-width client at the
/// control-mode PTY's 200 columns. A list already on its way when the window
/// was asked reports it as it was, and judged by that, every window the
/// client resized was asked twice.
pub(super) fn needs_resize(
    actual: Option<(u32, u32)>,
    desired: (u32, u32),
    asked: Option<((u32, u32), u8, u64)>,
    reports: u64,
) -> bool {
    if actual == Some(desired) {
        return false;
    }
    match asked {
        Some((prev, tries, asked_at)) if prev == desired => {
            reports > asked_at && tries < MAX_RESIZE_ATTEMPTS
        }
        _ => true,
    }
}

/// A float's window size: the side its tags name, held to the viewport (a
/// float wider than the screen is drawn clipped, and a program in it should
/// still fit what can be seen), and the viewport's own on a side they leave
/// open. Never less than a cell.
pub(super) fn float_size(
    (float_cols, float_rows): (Option<u32>, Option<u32>),
    (cols, rows): (u32, u32),
) -> (u32, u32) {
    let side = |own: Option<u32>, viewport: u32| own.map_or(viewport, |n| n.min(viewport)).max(1);
    (side(float_cols, cols), side(float_rows, rows))
}

impl<W> MonitorCore<W> {
    #[cfg(feature = "native")]
    pub(crate) fn watch_native_sizes(&mut self, now: Instant) {
        self.aggregator.manual_window_setup = false;
        self.native_sizes = Some(NativeSizes {
            next_poll: Some(now),
            leases: ViewportLeases::new(),
            windows: None,
        });
    }

    pub(super) fn poll_native_sizes(&mut self, now: Instant) -> Option<Vec<String>> {
        let native = self.native_sizes.as_mut()?;
        if now < native.next_poll? {
            return None;
        }
        native.next_poll = None;
        let id = self.fresh_reply_id();
        self.wait_for_reply(id, Waiter::NativeSizes, now);
        Some(
            self.aggregator
                .markers()
                .reply_wrapped_lines(id, NATIVE_SIZES_COMMAND),
        )
    }

    pub(super) fn native_sizes_reply(&mut self, output: Option<&str>, now: Instant) {
        if let Some(native) = self.native_sizes.as_mut() {
            if let Some(output) = output {
                let windows = native_windows(output);
                native.leases.retain_native_windows(&windows);
                native.windows = Some(windows);
            }
            native.next_poll = Some(now + NATIVE_SIZE_INTERVAL);
        }
    }

    /// A sidebar is sized to its own column ([`sidebar_dock`]): docked beside
    /// the pane grid, a full-width shell would wrap at the viewport's columns
    /// while the UI draws it 40 cells wide.
    ///
    /// [`sidebar_dock`]: crate::constants::sidebar_dock
    ///
    /// A float is sized to the grid its tags name
    /// ([`crate::constants::float_grid::size`]), never past the viewport: the UI draws it
    /// that many cells wide and tall over the tab, so a pane left at the
    /// viewport's size had a full-screen program draw most of itself outside
    /// the float's box.
    fn requested_sizes(&mut self, commands: &mut Vec<String>) -> Option<Vec<WindowSize>> {
        let (viewport_windows, sidebar_windows, float_windows) =
            self.aggregator.window_ids_by_sizing();
        let native_windows = match &mut self.native_sizes {
            Some(native) if !self.fixed_client_size => {
                let windows = native.windows.as_ref()?;
                commands.extend(
                    viewport_windows
                        .iter()
                        .filter(|id| windows.contains(*id))
                        .filter_map(|id| native.leases.return_to_native(id)),
                );
                Some(windows)
            }
            _ => None,
        };
        let Some((cols, rows)) = self.client_size else {
            return Some(Vec::new());
        };
        // A sidebar runs the full height of the app body in its own column
        // width. It keeps the viewport's rows unless the client set the rows
        // its column holds (the dock's rows are shorter than the pane grid's
        // — see `tmux_options::SIDEBAR_ROWS`).
        Some(
            viewport_windows
                .into_iter()
                .filter(|id| !native_windows.is_some_and(|windows| windows.contains(id)))
                .map(|id| WindowSize {
                    id,
                    size: (cols, rows),
                    viewport: true,
                })
                .chain(
                    sidebar_windows
                        .into_iter()
                        .map(|(id, sidebar_cols, sidebar_rows)| WindowSize {
                            id,
                            size: (sidebar_cols, sidebar_rows.unwrap_or(rows).max(1)),
                            viewport: false,
                        }),
                )
                .chain(
                    float_windows
                        .into_iter()
                        .map(|(id, float_cols, float_rows)| WindowSize {
                            id,
                            size: float_size((float_cols, float_rows), (cols, rows)),
                            viewport: false,
                        }),
                )
                .collect(),
        )
    }

    pub(super) fn size_windows(&mut self, now: Instant) -> Option<Action<W>> {
        let mut commands = Vec::new();
        let desired = self.requested_sizes(&mut commands)?;
        let live: HashSet<&WindowId> = desired.iter().map(|window| &window.id).collect();
        self.resize_attempts.retain(|wid, _| live.contains(wid));
        self.resize_given_up.retain(|wid| live.contains(wid));
        let reports = self.aggregator.pane_reports;
        let sent = self.pane_lists_sent;
        let pending: Vec<&WindowSize> = desired
            .iter()
            .filter(|WindowSize { id, size, .. }| {
                needs_resize(
                    self.aggregator.window_extent(id),
                    *size,
                    self.resize_attempts.get(id).copied(),
                    reports,
                )
            })
            .collect();
        if pending.is_empty() {
            // A window still the wrong size has stopped being asked: said
            // once, since silence here looks like success while the client
            // draws a grid tmux never agreed to.
            for WindowSize { id, size, .. } in &desired {
                let actual = self.aggregator.window_extent(id);
                if actual == Some(*size) {
                    continue;
                }
                let tries = self.resize_attempts.get(id).map_or(0, |a| a.1);
                if tries >= MAX_RESIZE_ATTEMPTS && self.resize_given_up.insert(id.clone()) {
                    warn!(
                        window = %id,
                        wanted = ?size,
                        actual = ?actual,
                        tries,
                        "tmux will not take this window size; no longer asking"
                    );
                }
            }
            return (!commands.is_empty()).then_some(Action::Send(commands));
        }
        debug!(count = pending.len(), "applying client size to windows");
        for WindowSize { id, size, viewport } in pending {
            if *viewport {
                if !self.viewport_resize(id, *size, now, &mut commands) {
                    continue;
                }
            } else {
                commands.push(resize_command(id, *size));
            }
            self.resize_given_up.remove(id);
            match self.resize_attempts.get_mut(id) {
                Some(entry) if entry.0 == *size => {
                    entry.1 = entry.1.saturating_add(1);
                    entry.2 = sent;
                }
                _ => {
                    self.resize_attempts.insert(id.clone(), (*size, 1, sent));
                }
            }
        }
        (!commands.is_empty()).then_some(Action::Send(commands))
    }
}

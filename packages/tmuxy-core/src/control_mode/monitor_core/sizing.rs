//! Size a tab to the watching native terminals first, or to the tmuxy
//! viewport when nobody is watching it in a native terminal. Docked sidebars
//! and floats keep their own geometry.

mod native;
#[cfg(all(test, feature = "native"))]
mod tests;

use super::mobile_viewport::{mobile_matches, relinquish_if, MobileViewport, MOBILE_GRID};
use super::viewport_lease::{ViewportLeases, ViewportResize};
use super::*;
use tracing::warn;

pub(super) struct NativeSizes {
    pub(super) next_poll: Option<Instant>,
    pub(super) leases: ViewportLeases,
    pub(super) mobile: HashMap<WindowId, MobileViewport>,
    #[cfg(feature = "native")]
    pub(super) incipient_mobile: HashMap<String, (WindowId, MobileViewport)>,
    /// Claims known at the point the in-band sample was sent. An old
    /// sample must not revoke a claim queued after it.
    sampled_mobile: HashMap<WindowId, String>,
    mobile_windows: HashSet<WindowId>,
    mobile_cleanup: Vec<String>,
    /// `None` until the first reply: until then a browser must not resize an
    /// existing window based on an assumption that nobody else is watching.
    windows: Option<HashSet<WindowId>>,
}

struct WindowSize {
    id: WindowId,
    size: (u32, u32),
    viewport: bool,
    mobile: Option<String>,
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
    /// An explicit loan is local to one tab; a foreign loan pins the same
    /// window through linked sessions. Otherwise native clients take priority
    /// over a passive browser report according to the ordinary policy.
    fn viewport_requests(
        &mut self,
        windows: Vec<WindowId>,
        commands: &mut Vec<String>,
    ) -> Option<Vec<WindowSize>> {
        let Some(native) = &mut self.native_sizes else {
            return Some(
                windows
                    .into_iter()
                    .filter_map(|id| {
                        self.client_size.map(|size| WindowSize {
                            id,
                            size,
                            viewport: true,
                            mobile: None,
                        })
                    })
                    .collect(),
            );
        };
        let watching = native.windows.as_ref()?;
        commands.append(&mut native.mobile_cleanup);
        Some(
            windows
                .into_iter()
                .filter_map(|id| {
                    if let Some(own) = native.mobile.get(&id) {
                        // After the real grid accepts the phone size, only a
                        // new explicit claim may move it again. A later stable
                        // mismatch is work the operator chose in native tmux.
                        if own.achieved {
                            return None;
                        }
                        return Some(WindowSize {
                            id,
                            size: own.size,
                            viewport: true,
                            mobile: Some(own.nonce.clone()),
                        });
                    }
                    if native.mobile_windows.contains(&id) {
                        return None;
                    }
                    if !self.fixed_client_size && watching.contains(&id) {
                        commands.extend(native.leases.return_to_native(&id));
                        return None;
                    }
                    self.client_size.map(|size| WindowSize {
                        id,
                        size,
                        viewport: true,
                        mobile: None,
                    })
                })
                .collect(),
        )
    }

    fn requested_sizes(&mut self, commands: &mut Vec<String>) -> Option<Vec<WindowSize>> {
        let (viewport, sidebars, floats) = self.aggregator.window_ids_by_sizing();
        let mut desired = self.viewport_requests(viewport, commands)?;
        if let Some((cols, rows)) = self.client_size {
            // A dock has its own column width and may have fewer rows than
            // the main grid. A float is bounded by the viewport.
            desired.extend(
                sidebars
                    .into_iter()
                    .map(|(id, own_cols, own_rows)| WindowSize {
                        id,
                        size: (own_cols, own_rows.unwrap_or(rows).max(1)),
                        viewport: false,
                        mobile: None,
                    }),
            );
            desired.extend(
                floats
                    .into_iter()
                    .map(|(id, own_cols, own_rows)| WindowSize {
                        id,
                        size: float_size((own_cols, own_rows), (cols, rows)),
                        viewport: false,
                        mobile: None,
                    }),
            );
        }
        Some(desired)
    }

    fn finish_unavailable_claim(
        &mut self,
        target: &WindowSize,
        now: Instant,
        commands: &mut Vec<String>,
    ) {
        let Some(nonce) = &target.mobile else {
            return;
        };
        let id = &target.id;
        let Some((last, tries, _)) = self.resize_attempts.get(id).copied() else {
            return;
        };
        if last != target.size || tries < MAX_RESIZE_ATTEMPTS || self.mobile_proof_pending(id) {
            return;
        }
        let (cols, rows) = target.size;
        let still_wrong = format!(
            "#{{&&:{},#{{!=:#{{{MOBILE_GRID}}},{cols}x{rows}}}}}",
            mobile_matches(nonce),
        );
        self.reject_mobile_claim(
            id,
            &still_wrong,
            now,
            commands,
            "The pane layout cannot fit the requested phone width; sizing was restored.",
        );
    }

    fn reject_mobile_claim(
        &mut self,
        id: &WindowId,
        matches: &str,
        now: Instant,
        commands: &mut Vec<String>,
        notice: &str,
    ) {
        if !self.resize_given_up.insert(id.clone()) {
            return;
        }
        let relinquish = relinquish_if(id, matches);
        let command = format!(
            "if-shell -F -t {id} '{matches}' {{ {relinquish} \
              ; display-message -p '{notice}' }}"
        );
        let reply = self.fresh_reply_id();
        self.wait_for_reply(reply, Waiter::ReportFailure, now);
        commands.extend(
            self.aggregator
                .markers()
                .reply_wrapped_lines(reply, &command),
        );
    }

    fn queue_viewport_resize(
        &mut self,
        target: &WindowSize,
        now: Instant,
        commands: &mut Vec<String>,
    ) -> bool {
        let WindowSize {
            id, size, mobile, ..
        } = target;
        match self.viewport_resize(id, *size, mobile.as_deref(), now, commands) {
            ViewportResize::Queued => {
                if let Some(nonce) = mobile {
                    self.request_mobile_geometry(id, nonce, now, commands);
                }
                true
            }
            ViewportResize::AwaitingPolicy => false,
            ViewportResize::Declined => {
                if let Some(nonce) = &target.mobile {
                    self.reject_mobile_claim(
                        id, &mobile_matches(nonce), now, commands,
                        "Phone width could not acquire this window sizing policy; the claim was released.",
                    );
                }
                false
            }
        }
    }

    fn mobile_proof_pending(&self, id: &WindowId) -> bool {
        self.native_sizes
            .as_ref()
            .and_then(|native| native.mobile.get(id))
            .is_some_and(|loan| loan.proof_pending)
    }

    fn wants_resize(&self, target: &WindowSize, reports: u64) -> bool {
        let attempts = self.resize_attempts.get(&target.id).copied();
        if target.mobile.is_some() {
            // The proof is authoritative even when a clamped resize does not
            // produce a layout change and hence never causes a new pane list.
            return !self.mobile_proof_pending(&target.id)
                && attempts.is_none_or(|(_, tries, _)| tries < MAX_RESIZE_ATTEMPTS);
        }
        needs_resize(
            self.aggregator.window_extent(&target.id),
            target.size,
            attempts,
            reports,
        )
    }

    pub(super) fn size_windows(&mut self, now: Instant) -> Option<Action<W>> {
        let mut commands = Vec::new();
        let desired = self.requested_sizes(&mut commands)?;
        let live: HashSet<&WindowId> = desired.iter().map(|window| &window.id).collect();
        self.resize_attempts.retain(|wid, _| live.contains(wid));
        self.resize_given_up.retain(|wid| live.contains(wid));
        let reports = self.aggregator.pane_reports;
        for target in &desired {
            self.finish_unavailable_claim(target, now, &mut commands);
        }
        let sent = self.pane_lists_sent;
        let pending: Vec<&WindowSize> = desired
            .iter()
            .filter(|target| self.wants_resize(target, reports))
            .collect();
        if pending.is_empty() {
            // A window still the wrong size has stopped being asked: said
            // once, since silence here looks like success while the client
            // draws a grid tmux never agreed to.
            for WindowSize {
                id, size, mobile, ..
            } in &desired
            {
                // The mobile proof owns retries and the terminal notice; a
                // passive warning must not consume its one-shot cleanup.
                if mobile.is_some() {
                    continue;
                }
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
        for target in pending {
            let WindowSize {
                id, size, viewport, ..
            } = target;
            if *viewport {
                if !self.queue_viewport_resize(target, now, &mut commands) {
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

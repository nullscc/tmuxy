//! Authoritative in-band observations of native viewers and mobile leases.

use super::super::mobile_viewport::{normal_tab, release_loan, yield_changed_grid, MOBILE};
use super::super::viewport_lease::LEASE;
use super::*;

/// A native terminal's SIGWINCH does not produce a window-layout event while
/// tmuxy's window-size is manual. Query through the active link, with at most
/// one such query outstanding so a slow tmux does not accumulate work.
const NATIVE_SIZE_INTERVAL: Duration = Duration::from_secs(1);
// `W` runs in each list-clients row's session, so windows linked across
// sessions have the same ID here. Match tmux's aggressive-resize rule:
// those windows use only terminals with that window currently selected.
const NATIVE_SIZES_COMMAND: &str = concat!(
    "list-clients -F 'C|#{?client_control_mode,#{client_pid}-#{client_created},}|",
    "#{W:#{?#{||:#{window_active},#{==:#{aggressive-resize},0}},#{window_id} ,}}",
    "|#{client_width}|#{client_height}|#{client_flags}'",
);

struct NativeObservation<'a> {
    windows: HashSet<WindowId>,
    controls: HashSet<&'a str>,
    claims: HashMap<WindowId, ObservedClaim<'a>>,
    leased: HashSet<WindowId>,
    linked_here: HashSet<WindowId>,
}

struct ObservedClaim<'a> {
    controller: &'a str,
    nonce: &'a str,
    marker: &'a str,
    normal: bool,
    size: Option<(u32, u32)>,
    grid: Option<(u32, u32)>,
}

fn read_observation(listing: &str) -> NativeObservation<'_> {
    let mut found = NativeObservation {
        windows: HashSet::new(),
        controls: HashSet::new(),
        claims: HashMap::new(),
        leased: HashSet::new(),
        linked_here: HashSet::new(),
    };
    for line in listing.lines() {
        match line.split('|').collect::<Vec<_>>()[..] {
            ["C", controller, linked, cols, rows, flags] => {
                if !controller.is_empty() {
                    found.controls.insert(controller);
                } else if cols.parse::<u32>().is_ok_and(|n| n > 0)
                    && rows.parse::<u32>().is_ok_and(|n| n > 0)
                    && !flags
                        .split(',')
                        .any(|f| matches!(f, "control-mode" | "ignore-size" | "suspended"))
                {
                    found.windows.extend(
                        linked
                            .split_whitespace()
                            .filter_map(|id| id.parse::<WindowId>().ok()),
                    );
                }
            }
            ["W", id, mobile, viewport, normal, cols, rows, grid] => {
                let Ok(id) = id.parse::<WindowId>() else {
                    continue;
                };
                found.linked_here.insert(id.clone());
                if !viewport.is_empty() {
                    found.leased.insert(id.clone());
                }
                if let Some((controller, nonce)) = marker_parts(mobile) {
                    found.claims.insert(
                        id,
                        ObservedClaim {
                            controller,
                            nonce,
                            marker: mobile,
                            normal: normal == "1",
                            size: cols.parse().ok().zip(rows.parse().ok()),
                            grid: parse_grid(grid),
                        },
                    );
                }
            }
            _ => {}
        }
    }
    found
}

fn parse_grid(grid: &str) -> Option<(u32, u32)> {
    let (cols, rows) = grid.split_once('x')?;
    Some((cols.parse().ok()?, rows.parse().ok()?))
}

/// Only parsed claim identities may be substituted into a tmux format.
fn marker_parts(marker: &str) -> Option<(&str, &str)> {
    let (controller, nonce) = marker.rsplit_once('-')?;
    let (pid, created) = controller.split_once('-')?;
    (pid.parse::<u64>().is_ok()
        && created.parse::<u64>().is_ok()
        && nonce.len() == 32
        && nonce.bytes().all(|b| b.is_ascii_hexdigit()))
    .then_some((controller, nonce))
}

impl NativeSizes {
    fn observe(&mut self, listing: &str) {
        let NativeObservation {
            windows,
            controls,
            claims,
            leased,
            linked_here,
        } = read_observation(listing);
        self.mobile_windows.clear();
        self.mobile_cleanup.clear();
        for (id, claim) in &claims {
            if controls.contains(claim.controller) {
                self.mobile_windows.insert(id.clone());
            } else {
                self.mobile_cleanup.push(relinquish_if(
                    id,
                    &format!("#{{==:#{{{MOBILE}}},{}}}", claim.marker),
                ));
            }
        }
        self.mobile.retain(|id, loan| {
            let Some(nonce) = self.sampled_mobile.get(id) else {
                return true;
            };
            if *nonce != loan.nonce {
                return true;
            }
            if !linked_here.contains(id) {
                // A moved or unlinked window can still exist on the same
                // socket, and this controller can still be alive. Release it
                // by global id before forgetting its exact claim.
                self.mobile_cleanup.push(release_loan(id, loan));
                return false;
            }
            let Some(claim) = claims
                .get(id)
                .filter(|claim| claim.nonce == *nonce && self.mobile_windows.contains(id))
            else {
                return false;
            };
            if !claim.normal {
                self.mobile_cleanup.push(relinquish_if(
                    id,
                    &format!(
                        "#{{&&:{},#{{==:{},0}}}}",
                        mobile_matches(nonce),
                        normal_tab()
                    ),
                ));
            } else if claim.size == Some(loan.size) && claim.grid == claim.size {
                loan.achieved = true;
            } else if claim.grid.is_some() && claim.size.is_some() && claim.grid != claim.size {
                self.mobile_cleanup.push(yield_changed_grid(id, nonce));
            }
            true
        });
        self.leases
            .observe_native_windows(&windows, &leased, &self.mobile_windows);
        self.windows = Some(windows);
    }
}

impl<W> MonitorCore<W> {
    /// Read the real window dimensions directly behind the resize. A layout
    /// snapshot can still describe an earlier claim on this same window.
    pub(super) fn request_mobile_geometry(
        &mut self,
        id: &WindowId,
        nonce: &str,
        now: Instant,
        commands: &mut Vec<String>,
    ) {
        if let Some(loan) = self
            .native_sizes
            .as_mut()
            .and_then(|native| native.mobile.get_mut(id))
        {
            loan.proof_pending = true;
        }
        let reply = self.fresh_reply_id();
        self.wait_for_reply(
            reply,
            Waiter::MobileGeometry(id.clone(), nonce.to_owned()),
            now,
        );
        let command = format!(
            "display-message -p -t {id} '#{{window_id}}|#{{{MOBILE}}}|#{{window_width}}|#{{window_height}}|#{{{MOBILE_GRID}}}'"
        );
        commands.extend(
            self.aggregator
                .markers()
                .reply_wrapped_lines(reply, &command),
        );
    }

    pub(in crate::control_mode::monitor_core) fn mobile_geometry_reply(
        &mut self,
        id: &WindowId,
        nonce: &str,
        output: Option<&str>,
    ) {
        let Some(loan) = self
            .native_sizes
            .as_mut()
            .and_then(|native| native.mobile.get_mut(id))
            .filter(|loan| loan.nonce == nonce)
        else {
            return;
        };
        loan.proof_pending = false;
        let Some(output) = output else { return };
        let [window, marker, cols, rows, grid] = output.trim().split('|').collect::<Vec<_>>()[..]
        else {
            return;
        };
        if window == id.as_str()
            && marker_parts(marker).is_some_and(|(_, observed)| observed == nonce)
            && cols.parse().ok().zip(rows.parse().ok()) == Some(loan.size)
            && parse_grid(grid) == Some(loan.size)
        {
            loan.achieved = true;
        }
    }

    #[cfg(feature = "native")]
    pub(crate) fn watch_native_sizes(&mut self, now: Instant) {
        self.aggregator.manual_window_setup = false;
        self.native_sizes = Some(NativeSizes {
            next_poll: Some(now),
            leases: ViewportLeases::new(),
            mobile: HashMap::new(),
            incipient_mobile: HashMap::new(),
            sampled_mobile: HashMap::new(),
            mobile_windows: HashSet::new(),
            mobile_cleanup: Vec::new(),
            windows: None,
        });
    }

    pub(in crate::control_mode::monitor_core) fn poll_native_sizes(
        &mut self,
        now: Instant,
    ) -> Option<Vec<String>> {
        let native = self.native_sizes.as_mut()?;
        if now < native.next_poll? {
            return None;
        }
        native.next_poll = None;
        native.sampled_mobile = native
            .mobile
            .iter()
            .map(|(id, loan)| (id.clone(), loan.nonce.clone()))
            .collect();
        let id = self.fresh_reply_id();
        self.wait_for_reply(id, Waiter::NativeSizes, now);
        let command = format!(
            "{NATIVE_SIZES_COMMAND}\nlist-windows -F 'W|#{{window_id}}|#{{{MOBILE}}}|#{{{LEASE}}}|{}|#{{window_width}}|#{{window_height}}|#{{{MOBILE_GRID}}}'",
            normal_tab(),
        );
        Some(self.aggregator.markers().reply_wrapped_lines(id, &command))
    }

    pub(in crate::control_mode::monitor_core) fn native_sizes_reply(
        &mut self,
        output: Option<&str>,
        now: Instant,
    ) {
        if let Some(native) = self.native_sizes.as_mut() {
            if let Some(output) = output {
                native.observe(output);
            }
            native.next_poll = Some(now + NATIVE_SIZE_INTERVAL);
        }
    }
}

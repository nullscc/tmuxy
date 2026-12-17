//! Window-sizing ownership on a socket shared by several monitors. A viewport
//! can use `resizew` temporarily and return the window to its prior policy.

use super::mobile_viewport::{
    manual_grid_unowned, mobile_matches, normal_tab, MOBILE, MOBILE_GRID,
};
use super::*;

pub(super) const LEASE: &str = "@tmuxy-viewport-lease";
const PRIOR: &str = "#{s/^[^-]*-//:@tmuxy-viewport-lease}";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum ViewportResize {
    Queued,
    AwaitingPolicy,
    Declined,
}

#[derive(Debug)]
enum Policy {
    Inherit(&'static str),
    Local(&'static str),
    Leased,
    OperatorManual,
    Unavailable,
}

impl Policy {
    fn parse(output: &str) -> Self {
        let mut lines = output.lines();
        let Some((mode, lease)) = lines.next().and_then(|line| line.split_once('|')) else {
            return Self::Unavailable;
        };
        if mode == "manual" {
            return if lease.is_empty() {
                Self::OperatorManual
            } else {
                Self::Leased
            };
        }
        let mode = match mode {
            "largest" => "largest",
            "latest" => "latest",
            "smallest" => "smallest",
            _ => return Self::Unavailable,
        };
        // An operator may have restored automatic sizing while a lease was
        // active. Use their current local policy, even if its old marker
        // still exists.
        match lines.next() {
            None => Self::Inherit(mode),
            Some("largest") => Self::Local("largest"),
            Some("latest") => Self::Local("latest"),
            Some("smallest") => Self::Local("smallest"),
            _ => Self::Unavailable,
        }
    }
}

pub(super) struct ViewportLeases {
    token: String,
    policies: HashMap<WindowId, Policy>,
    pending: HashSet<WindowId>,
    returned: HashSet<WindowId>,
    owned: HashSet<WindowId>,
    declined: HashMap<WindowId, (u32, u32)>,
}

impl ViewportLeases {
    #[cfg(feature = "native")]
    pub(super) fn new() -> Self {
        Self {
            token: crate::random::token(),
            policies: HashMap::new(),
            pending: HashSet::new(),
            returned: HashSet::new(),
            owned: HashSet::new(),
            declined: HashMap::new(),
        }
    }

    pub(super) fn reply(&mut self, window: WindowId, output: Option<&str>) {
        self.pending.remove(&window);
        self.policies
            .insert(window, output.map_or(Policy::Unavailable, Policy::parse));
    }

    #[cfg(feature = "native")]
    pub(super) fn reconsider(&mut self, window: &WindowId) {
        self.policies.remove(window);
        self.declined.remove(window);
    }

    pub(super) fn observe_native_windows(
        &mut self,
        native_windows: &HashSet<WindowId>,
        leased: &HashSet<WindowId>,
        mobile: &HashSet<WindowId>,
    ) {
        // A previous attempt may have been blocked by a phone that had
        // just claimed the linked window. The fresh observation proves
        // a desktop can retry after the phone marker is gone.
        self.returned.retain(|id| {
            native_windows.contains(id) && (!leased.contains(id) || mobile.contains(id))
        });
    }

    #[cfg(feature = "native")]
    pub(super) fn shutdown_commands(&self) -> Vec<String> {
        self.owned
            .iter()
            .map(|id| {
                let matches = format!("#{{m:{}-*,#{{{LEASE}}}}}", self.token);
                return_policy(id, &matches)
            })
            .collect()
    }

    pub(super) fn return_to_native(&mut self, id: &WindowId) -> Option<String> {
        self.policies.remove(id);
        self.declined.remove(id);
        self.returned
            .insert(id.clone())
            .then(|| return_policy(id, &format!("#{{{LEASE}}}")))
    }
}

pub(super) fn lease_grid_matches() -> String {
    format!("#{{==:#{{{MOBILE_GRID}}},#{{window_width}}x#{{window_height}}}}")
}

pub(super) fn return_policy(id: &WindowId, matches: &str) -> String {
    let unchanged = lease_grid_matches();
    format!(
        "if-shell -F -t {id} '#{{&&:#{{==:#{{{MOBILE}}},}},{matches}}}' {{ \
            if-shell -F -t {id} '#{{&&:#{{==:#{{window-size}},manual}},{unchanged}}}' {{ \
                if-shell -F -t {id} '#{{==:{PRIOR},inherit}}' \
                    {{ set-option -wu -t {id} window-size }} \
                    {{ set-option -wF -t {id} window-size '{PRIOR}' }} }} \
            ; set-option -wu -t {id} {LEASE} ; set-option -qwu -t {id} {MOBILE_GRID} }}"
    )
}

/// The resize and its actual resulting grid, even if clamped, are one tmux
/// queue operation. Later manual edits are distinguishable from the app's
/// own sizing for both passive viewports and phone loans.
fn record_grid(id: &WindowId, owner: &str) -> String {
    format!(
        "if-shell -F -t {id} '#{{&&:{owner},#{{&&:#{{{LEASE}}},#{{==:#{{window-size}},manual}}}}}}' \
         {{ set-option -wF -t {id} {MOBILE_GRID} '#{{window_width}}x#{{window_height}}' }}"
    )
}

fn resize_existing_lease(id: &WindowId, resize: &str, fixed: bool, mobile: bool) -> String {
    let manual_lease = format!("#{{&&:#{{{LEASE}}},#{{==:#{{window-size}},manual}}}}");
    // A phone checks the current proof in its exact-owner guard. Fixed
    // sizing remains an explicit override.
    let action = if mobile || fixed {
        resize.to_owned()
    } else {
        let unchanged = lease_grid_matches();
        let preserve = return_policy(id, &format!("#{{{LEASE}}}"));
        format!("if-shell -F -t {id} '{unchanged}' {{ {resize} }} {{ {preserve} }}")
    };
    format!("if-shell -F -t {id} '{manual_lease}' {{ {action} }}")
}

impl<W> MonitorCore<W> {
    pub(super) fn viewport_resize(
        &mut self,
        id: &WindowId,
        size: (u32, u32),
        mobile: Option<&str>,
        now: Instant,
        commands: &mut Vec<String>,
    ) -> ViewportResize {
        let resize = sizing::resize_command(id, size);
        let Some(native) = &mut self.native_sizes else {
            commands.push(resize);
            return ViewportResize::Queued;
        };
        // This must run in tmux's queue: a linked monitor's last observation
        // can be older than an explicit claim or the terminal's reclaim key.
        let owner = mobile.map_or_else(
            || format!("#{{==:#{{{MOBILE}}},}}"),
            |nonce| format!("#{{&&:{},{}}}", normal_tab(), mobile_matches(nonce)),
        );
        let leased_resize = format!("{resize} ; {}", record_grid(id, &owner));
        let continuing =
            resize_existing_lease(id, &leased_resize, self.fixed_client_size, mobile.is_some());
        let can_resize = if mobile.is_some() {
            format!("#{{&&:{owner},#{{==:{},0}}}}", manual_grid_unowned())
        } else {
            owner
        };
        let guarded = |command| format!("if-shell -F -t {id} '{can_resize}' {{ {command} }}");
        let leases = &mut native.leases;
        leases.returned.remove(id);
        if !self.fixed_client_size && leases.declined.get(id) == Some(&size) {
            return ViewportResize::Declined;
        }
        let (prior, mode) = match leases.policies.remove(id) {
            Some(Policy::Inherit(mode)) => ("inherit", mode),
            Some(Policy::Local(mode)) => (mode, mode),
            Some(Policy::Leased) => {
                commands.push(guarded(continuing));
                return ViewportResize::Queued;
            }
            Some(Policy::OperatorManual) => {
                if self.fixed_client_size && mobile.is_none() {
                    commands.push(guarded(resize));
                    return ViewportResize::Queued;
                }
                leases.declined.insert(id.clone(), size);
                return ViewportResize::Declined;
            }
            Some(Policy::Unavailable) => {
                leases.declined.insert(id.clone(), size);
                return ViewportResize::Declined;
            }
            None => {
                if leases.pending.insert(id.clone()) {
                    let reply = self.fresh_reply_id();
                    self.wait_for_reply(reply, Waiter::WindowSizePolicy(id.clone()), now);
                    let query = format!(
                        "display-message -p -t {id} '#{{window-size}}|#{{{LEASE}}}'\n\
                         show-options -wqv -t {id} window-size"
                    );
                    commands.extend(self.aggregator.markers().reply_wrapped_lines(reply, &query));
                }
                return ViewportResize::AwaitingPolicy;
            }
        };
        let owner = &leases.token;
        leases.owned.insert(id.clone());
        // The conditional runs in tmux's queue. If another monitor has
        // already leased this window, preserve its original policy. If
        // someone made the window manual in the meantime, they own its size.
        commands.push(guarded(format!(
            "if-shell -F -t {id} '#{{==:#{{window-size}},{mode}}}' \
                {{ set-option -w -t {id} {LEASE} '{owner}-{prior}' ; {leased_resize} }} \
                {{ {continuing} }}"
        )));
        ViewportResize::Queued
    }

    #[cfg(feature = "native")]
    pub(crate) fn return_owned_viewports(&self) -> Vec<String> {
        self.native_sizes.as_ref().map_or_else(Vec::new, |native| {
            native
                .mobile_release_commands(None, None)
                .into_iter()
                .chain(native.leases.shutdown_commands())
                .collect()
        })
    }
}

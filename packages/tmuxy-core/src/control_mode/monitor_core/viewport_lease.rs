//! Window-sizing ownership on a socket shared by several monitors. A viewport
//! can use `resizew` temporarily and return the window to its prior policy.

use super::*;

const LEASE: &str = "@tmuxy-viewport-lease";
const PRIOR: &str = "#{s/^[^-]*-//:@tmuxy-viewport-lease}";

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

    pub(super) fn retain_native_windows(&mut self, native_windows: &HashSet<WindowId>) {
        self.returned.retain(|id| native_windows.contains(id));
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

fn return_policy(id: &WindowId, matches: &str) -> String {
    format!(
        "if-shell -F -t {id} '{matches}' {{ \
            if-shell -F -t {id} '#{{==:#{{window-size}},manual}}' {{ \
                if-shell -F -t {id} '#{{==:{PRIOR},inherit}}' \
                    {{ set-option -wu -t {id} window-size }} \
                    {{ set-option -wF -t {id} window-size '{PRIOR}' }} }} \
            ; set-option -wu -t {id} {LEASE} }}"
    )
}

impl<W> MonitorCore<W> {
    pub(super) fn viewport_resize(
        &mut self,
        id: &WindowId,
        size: (u32, u32),
        now: Instant,
        commands: &mut Vec<String>,
    ) -> bool {
        let resize = sizing::resize_command(id, size);
        let Some(native) = &mut self.native_sizes else {
            commands.push(resize);
            return true;
        };
        let leases = &mut native.leases;
        leases.returned.remove(id);
        if !self.fixed_client_size && leases.declined.get(id) == Some(&size) {
            return false;
        }
        let (prior, mode) = match leases.policies.remove(id) {
            Some(Policy::Inherit(mode)) => ("inherit", mode),
            Some(Policy::Local(mode)) => (mode, mode),
            Some(Policy::Leased) => {
                commands.push(format!(
                    "if-shell -F -t {id} '#{{&&:#{{{LEASE}}},#{{==:#{{window-size}},manual}}}}' {{ {resize} }}"
                ));
                return true;
            }
            Some(Policy::OperatorManual) => {
                if self.fixed_client_size {
                    commands.push(resize);
                    return true;
                }
                leases.declined.insert(id.clone(), size);
                return false;
            }
            Some(Policy::Unavailable) => {
                leases.declined.insert(id.clone(), size);
                return false;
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
                return false;
            }
        };
        let owner = &leases.token;
        leases.owned.insert(id.clone());
        // The conditional runs in tmux's queue. If another monitor has
        // already leased this window, preserve its original policy. If
        // someone made the window manual in the meantime, they own its size.
        commands.push(format!(
            "if-shell -F -t {id} '#{{==:#{{window-size}},{mode}}}' \
                {{ set-option -w -t {id} {LEASE} '{owner}-{prior}' ; {resize} }} \
                {{ if-shell -F -t {id} '#{{&&:#{{{LEASE}}},#{{==:#{{window-size}},manual}}}}' {{ {resize} }} }}"
        ));
        true
    }

    #[cfg(feature = "native")]
    pub(crate) fn return_owned_viewports(&self) -> Vec<String> {
        self.native_sizes
            .as_ref()
            .map_or_else(Vec::new, |native| native.leases.shutdown_commands())
    }
}

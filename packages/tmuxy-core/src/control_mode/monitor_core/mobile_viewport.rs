//! Explicit, window-scoped sizing loans. The resident control client names
//! its loan in tmux, so linked monitors agree on the same window's owner.

use super::*;
use crate::constants::tmux_options::WINDOW_TYPE;

pub(super) const MOBILE: &str = "@tmuxy-mobile-viewport";
pub(super) const MOBILE_GRID: &str = "@tmuxy-mobile-grid";

pub(super) fn normal_tab() -> String {
    format!("#{{||:#{{==:#{{{WINDOW_TYPE}}},}},#{{==:#{{{WINDOW_TYPE}}},tab}}}}")
}

pub(super) struct MobileViewport {
    #[cfg(feature = "native")]
    pub(super) client: u64,
    pub(super) nonce: String,
    pub(super) size: (u32, u32),
    pub(super) achieved: bool,
    pub(super) proof_pending: bool,
}

pub(super) fn mobile_matches(nonce: &str) -> String {
    format!("#{{m:*-{nonce},#{{{MOBILE}}}}}")
}

pub(super) fn manual_grid_unowned() -> String {
    format!(
        "#{{&&:#{{==:#{{window-size}},manual}},#{{==:{},0}}}}",
        super::viewport_lease::lease_grid_matches(),
    )
}

pub(super) fn relinquish_if(window: &WindowId, matches: &str) -> String {
    let restore = super::viewport_lease::return_policy(
        window,
        &format!("#{{{}}}", super::viewport_lease::LEASE),
    );
    // Another linked monitor may already be shutting down while our
    // marker blocks its ordinary lease cleanup. Restore on release.
    format!(
        "if-shell -F -t {window} '{matches}' {{ \
          set-option -qwu -t {window} {MOBILE} ; {restore} \
          ; set-option -qwu -t {window} {MOBILE_GRID} }}"
    )
}

pub(super) fn yield_changed_grid(window: &WindowId, nonce: &str) -> String {
    let owns = mobile_matches(nonce);
    relinquish_if(window, &format!("#{{&&:{owns},{}}}", manual_grid_unowned()))
}

pub(super) fn release_loan(window: &WindowId, loan: &MobileViewport) -> String {
    relinquish_if(window, &mobile_matches(&loan.nonce))
}

/// Validate the real target and ownership in tmux's queue, not against a
/// possibly stale monitor snapshot. Declining a conflicting native resize also
/// removes the previous loan; an unapplied loan has no grid proof to conflict.
#[cfg(feature = "native")]
fn mobile_claim_command(target: &str, window: &WindowId, nonce: &str) -> String {
    let tab = normal_tab();
    let changed = manual_grid_unowned();
    let preserve = relinquish_if(window, &changed);
    let lease = super::viewport_lease::LEASE;
    // A replacement inherits the app lease's already proven grid. Only an
    // automatic window is awaiting its first new manual geometry.
    format!(
        "if-shell -F -t {target} '#{{&&:{tab},#{{==:#{{window_id}},{window}}}}}' {{ \
            if-shell -F -t {window} '{changed}' {{ {preserve} }} \
            {{ if-shell -F -t {window} '#{{||:#{{!=:#{{window-size}},manual}},#{{{lease}}}}}' {{ \
                if-shell -F -t {window} '#{{!=:#{{window-size}},manual}}' \
                    {{ set-option -qwu -t {window} {MOBILE_GRID} }} \
                ; set-option -wF -t {window} {MOBILE} '#{{client_pid}}-#{{client_created}}-{nonce}' \
                ; display-message -p accepted }} }} }}"
    )
}

#[cfg(feature = "native")]
impl<W> MonitorCore<W> {
    pub(in crate::control_mode) fn set_mobile_viewport(
        &mut self,
        client: u64,
        window: WindowId,
        size: Option<(u32, u32)>,
        reply: W,
        now: Instant,
    ) -> Vec<Action<W>> {
        let Some(native) = &mut self.native_sizes else {
            return vec![Action::Answer(
                reply,
                CommandReply::failed("Mobile sizing needs a native tmux monitor"),
            )];
        };
        let command = if let Some(size) = size {
            match self.prepare_mobile_claim(client, &window, size) {
                Ok((command, nonce)) => (command, Some(nonce)),
                Err(error) => return vec![Action::Answer(reply, CommandReply::failed(error))],
            }
        } else {
            let commands = native.release_mobile(Some(client), Some(&window));
            if commands.is_empty() {
                return vec![Action::Answer(
                    reply,
                    CommandReply {
                        output: String::new(),
                        error: None,
                    },
                )];
            }
            (commands.join("\n"), None)
        };
        let id = self.fresh_reply_id();
        let (command, nonce) = command;
        let waiter = match nonce {
            Some(nonce) => Waiter::MobileClaim(reply, window, nonce),
            None => Waiter::Caller(reply),
        };
        self.wait_for_reply(id, waiter, now);
        vec![Action::Send(
            self.aggregator.markers().reply_wrapped_lines(id, &command),
        )]
    }

    fn prepare_mobile_claim(
        &mut self,
        client: u64,
        window: &WindowId,
        size: (u32, u32),
    ) -> Result<(String, String), &'static str> {
        if self.fixed_client_size {
            return Err("This session has a fixed terminal size");
        }
        if !self.aggregator.has_viewport_tab(window) {
            return Err("This window is not a terminal tab in your session");
        }
        let session = self
            .aggregator
            .session_target()
            .ok_or("The tmux session is not ready")?;
        let target = crate::tmux_quote(&format!("{session}:{window}"));
        let native = self
            .native_sizes
            .as_mut()
            .ok_or("Mobile sizing needs a native tmux monitor")?;

        let nonce = crate::random::token();
        let command = mobile_claim_command(&target, window, &nonce);
        native.incipient_mobile.insert(
            nonce.clone(),
            (
                window.clone(),
                MobileViewport {
                    client,
                    nonce: nonce.clone(),
                    size,
                    achieved: false,
                    proof_pending: false,
                },
            ),
        );
        Ok((command, nonce))
    }

    /// The owner's stream ended, or a fixed policy took precedence. Thwart a
    /// competing claim even if its marker won before this write reached tmux.
    pub(in crate::control_mode) fn release_mobile_viewports(
        &mut self,
        client: Option<u64>,
    ) -> Vec<Action<W>> {
        let Some(native) = &mut self.native_sizes else {
            return Vec::new();
        };
        let commands = native.release_mobile(client, None);
        if commands.is_empty() {
            return Vec::new();
        }
        vec![Action::Send(commands)]
    }

    pub(super) fn finish_mobile_claim(
        &mut self,
        nonce: &str,
        accepted: bool,
        actions: &mut Vec<Action<W>>,
    ) -> bool {
        let Some(native) = &mut self.native_sizes else {
            return false;
        };
        let proposed = native.incipient_mobile.remove(nonce);
        let Some((window, loan)) = proposed.filter(|_| accepted) else {
            return false;
        };
        let mut previous = Vec::new();
        native.mobile.retain(|id, old| {
            if *id != window && old.client == loan.client {
                previous.push(release_loan(id, old));
                false
            } else {
                true
            }
        });
        if !previous.is_empty() {
            actions.push(Action::Send(previous));
        }
        // This is an explicit request, not another passive report of the
        // same size. The operator may have changed window policy since it.
        native.leases.reconsider(&window);
        native.mobile.insert(window.clone(), loan);
        self.resize_attempts.remove(&window);
        self.resize_given_up.remove(&window);
        true
    }

    pub(super) fn on_mobile_reply(
        &mut self,
        waiter: W,
        window: &WindowId,
        nonce: &str,
        mut reply: CommandReply,
        actions: &mut Vec<Action<W>>,
    ) {
        let accepted = reply.error.is_none() && reply.output.trim() == "accepted";
        if !self.finish_mobile_claim(nonce, accepted, actions) {
            actions.push(Action::Send(vec![relinquish_if(
                window,
                &mobile_matches(nonce),
            )]));
            reply
                .error
                .get_or_insert_with(|| "This window cannot be claimed for phone sizing".into());
        }
        actions.push(Action::Answer(waiter, reply));
    }
}

#[cfg(feature = "native")]
impl super::sizing::NativeSizes {
    pub(super) fn mobile_release_commands(
        &self,
        client: Option<u64>,
        window: Option<&WindowId>,
    ) -> Vec<String> {
        self.mobile
            .iter()
            .chain(self.incipient_mobile.values().map(|(id, loan)| (id, loan)))
            .filter(|(id, loan)| {
                client.is_none_or(|c| loan.client == c) && window.is_none_or(|w| *id == w)
            })
            .map(|(id, loan)| release_loan(id, loan))
            .collect()
    }

    fn release_mobile(&mut self, client: Option<u64>, window: Option<&WindowId>) -> Vec<String> {
        let matches = |id: &WindowId, loan: &MobileViewport| {
            client.is_none_or(|c| loan.client == c) && window.is_none_or(|w| id == w)
        };
        let commands = self.mobile_release_commands(client, window);
        self.mobile.retain(|id, loan| !matches(id, loan));
        self.incipient_mobile
            .retain(|_, (id, loan)| !matches(id, loan));
        commands
    }
}

#[cfg(all(test, feature = "native"))]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn rejection_and_late_replies_cannot_strand_a_confirmed_mobile_claim() {
        let now = Instant::now();
        let mut core = MonitorCore::<u32>::new("work", "tmux", now);
        core.watch_native_sizes(now);
        let window = WindowId::from_number(1);
        for nonce in ["first", "rejected", "late"] {
            core.native_sizes.as_mut().unwrap().incipient_mobile.insert(
                nonce.to_string(),
                (
                    window.clone(),
                    MobileViewport {
                        client: 7,
                        nonce: nonce.to_string(),
                        size: (40, 24),
                        achieved: false,
                        proof_pending: false,
                    },
                ),
            );
        }
        let mut effects = Vec::new();
        assert!(core.finish_mobile_claim("first", true, &mut effects));
        assert!(!core.finish_mobile_claim("rejected", false, &mut effects));
        let actions = core.release_mobile_viewports(Some(7));
        let [Action::Send(commands)] = actions.as_slice() else {
            panic!("disconnect must relinquish both the confirmed and in-flight claims");
        };
        assert_eq!(commands.len(), 2);
        assert!(commands.iter().any(|command| command.contains("*-first")));
        assert!(commands.iter().any(|command| command.contains("*-late")));
        assert!(!core.finish_mobile_claim("late", true, &mut effects));
        assert!(core.native_sizes.as_ref().unwrap().mobile.is_empty());
    }
}

use std::sync::Arc;
use std::time::Duration;
use tmuxy_core::control_mode::{MonitorCommandSender, MonitorConfig};
use tmuxy_core::host::{self, Attempt, Ended, GaveUp, Host, HostEvent, SessionRuntime, Task};
use tmuxy_core::TmuxError;
use tracing::{debug, error, info, warn};

use crate::state::AppState;

/// Run the session's monitor until its last client leaves, its session is
/// destroyed, the server shuts down, or tmux refuses it too many times
/// (`tmuxy_core::host::supervise`).
pub async fn start_monitoring(
    runtime: Arc<SessionRuntime>,
    session: String,
    state: Arc<AppState>,
    create_session: bool,
) {
    let host = ServerHost {
        config: host::monitor_config(&session, create_session),
        runtime: Arc::clone(&runtime),
        session,
        state,
        first_connect: true,
    };
    host::supervise(host, runtime).await;
}

/// What the web server does around the monitor loop: a session's monitor
/// lives while clients watch it.
pub(super) struct ServerHost {
    pub(super) config: MonitorConfig,
    pub(super) runtime: Arc<SessionRuntime>,
    pub(super) session: String,
    pub(super) state: Arc<AppState>,
    pub(super) first_connect: bool,
}

impl ServerHost {
    /// True if this missing session is still eligible for a startup retry.
    /// A monitor that attached to an existing session never creates it, and
    /// a session can already serve a pane before its run counts as healthy.
    fn can_retry_creation(&self, ever_ran: bool) -> bool {
        self.config.create_session && !ever_ran && !self.runtime.has_served_ready_state()
    }

    async fn forget_session(&self) {
        let mut sessions = self.state.sessions.write().await;
        sessions.remove(&self.session);
    }

    /// Forget the session if no client is watching it, under one lock, so a
    /// client registering between the check and the removal is not left on
    /// an orphaned broadcast with no monitor.
    async fn stop_if_idle(&self) -> bool {
        let mut sessions = self.state.sessions.write().await;
        let watched = sessions
            .get(&self.session)
            .is_some_and(|conns| !conns.connections.is_empty());
        if !watched {
            sessions.remove(&self.session);
        }
        !watched
    }

    async fn fatal(&self, message: &str) {
        self.runtime.emit(HostEvent::Fatal {
            message: message.to_string(),
        });
        error!(session = %self.session, msg = %message, "monitor FATAL");
        self.forget_session().await;
    }
}

impl Host for ServerHost {
    async fn before_attempt(&mut self, ever_ran: bool) -> Attempt {
        let session = &self.session;
        if self.state.shutdown.is_cancelled() {
            info!(%session, "shutdown signalled, stopping monitor loop");
            self.forget_session().await;
            return Attempt::Stop;
        }

        if !self.first_connect && self.stop_if_idle().await {
            info!(%session, "no clients, stopping monitor loop");
            return Attempt::Stop;
        }

        let mut config = self.config.clone();
        if !self.first_connect {
            if host::session_exists(session).await {
                config.create_session = false;
            } else if !self.can_retry_creation(ever_ran) {
                info!(%session, "tmux session no longer exists, stopping monitor loop");
                return Attempt::Stop;
            } else {
                warn!(%session, "tmux session died before running, will recreate");
                config.create_session = true;
            }
        }
        self.first_connect = false;
        Attempt::Connect(config)
    }

    /// Through an existing monitor's CC connection when there is one: an
    /// external `tmux new-session -d` while a CC client is attached crashes
    /// tmux 3.5a.
    async fn create_session(&mut self, config: &mut MonitorConfig) {
        let session = &self.session;
        // Only a peer whose tmux session actually EXISTS can run the command:
        // the map also holds sessions that are themselves still being created,
        // and two of those pick each other as courier, every round, forever.
        //
        // Nor a peer nobody is watching: its last client left and it is in the
        // grace period before its monitor detaches, and a session made through
        // it is born to a connection that closes a second later. With no
        // watched peer, the direct `-CC new-session` is the path. (A
        // courier-made session's shell has printed before our monitor
        // attaches, so its content arrives in the very first states: the
        // client's `adoptInitialState`, tmuxy-ui's stateSequencer.ts, holds it.)
        let candidates: Vec<(String, MonitorCommandSender, usize)> = {
            let sessions = self.state.sessions.read().await;
            sessions
                .iter()
                .filter(|(name, _)| *name != session)
                .filter(|(_, conns)| !conns.connections.is_empty())
                .filter_map(|(name, conns)| {
                    conns
                        .runtime
                        .tx_now()
                        .map(|tx| (name.clone(), tx, conns.connections.len()))
                })
                .collect()
        };
        let mut courier = None;
        for (name, tx, viewers) in candidates {
            if host::session_exists(&name).await {
                courier = Some((name, tx, viewers));
                break;
            }
        }
        // Which way a session is born is one of the few things that differs
        // between one that comes up and one whose pane stays blank, so the
        // trace keeps it (docs/TRACING.md, pane lifecycle).
        let Some((via_session, tx, viewers)) = courier else {
            debug!(%session, via = "direct", viewers = 0usize, "session creation path");
            return;
        };
        debug!(%session, via = "courier", viewers, "session creation path");

        info!(%session, %via_session, "creating session via existing CC client");
        match host::create_session_via(&tx, config).await {
            Ok(()) => {
                info!(%session, "session created successfully via CC");
                config.create_session = false;
            }
            Err(e) => {
                warn!(%session, %via_session, error = %e, "session creation via CC failed, creating directly");
            }
        }
    }

    /// The session may have been cleaned up between the connect and now.
    async fn connected(&mut self) -> bool {
        if self.state.shutdown.is_cancelled() {
            return false;
        }
        let watched = self.state.sessions.read().await.contains_key(&self.session);
        if !watched {
            warn!(session = %self.session, "session gone before the monitor attached, stopping");
        }
        watched
    }

    async fn ended(&mut self) -> Ended {
        Ended::Judge
    }

    /// `SessionNotFound` after the session was already destroyed (an external
    /// `tmux kill-session`) means the user intentionally tore it down: stop
    /// instead of looping forever trying to attach. Everything else is counted
    /// and retried.
    async fn connect_failed(&mut self, error: &TmuxError, ever_ran: bool) -> bool {
        if !ever_ran || !matches!(error, TmuxError::SessionNotFound { .. }) {
            return false;
        }
        info!(session = %self.session, %error, "session destroyed externally, stopping monitor loop");
        self.forget_session().await;
        true
    }

    async fn gave_up(&mut self, message: String) -> GaveUp {
        self.fatal(&message).await;
        GaveUp::Stop
    }

    async fn spawn(&self, task: Task) {
        self.state.spawn(task).await;
    }

    /// Cancellable, so a Ctrl+C during a retry is seen at once.
    async fn sleep(&self, duration: Duration) {
        tokio::select! {
            _ = tokio::time::sleep(duration) => {}
            _ = self.state.shutdown.cancelled() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::SessionConnections;
    use tmuxy_core::control_mode::{StateAggregator, StateEmitter};
    use tmuxy_core::{PaneId, StateUpdate, TmuxPane, WindowId};

    #[test]
    fn a_missing_session_is_retried_until_a_ready_pane_was_served() {
        let session = "work";
        let state = Arc::new(AppState::default());
        let runtime = SessionConnections::new(session, &state).runtime;
        let host = ServerHost {
            config: host::monitor_config(session, true),
            runtime: Arc::clone(&runtime),
            session: session.into(),
            state,
            first_connect: false,
        };
        assert!(host.can_retry_creation(false));
        assert!(!host.can_retry_creation(true));

        let mut ready = StateAggregator::with_session_name(session).to_tmux_state();
        let pane = PaneId::from_number(1);
        let window = WindowId::from_number(1);
        ready.active_pane_id = Some(pane.clone());
        ready.active_window_id = Some(window.clone());
        ready.panes.push(TmuxPane::blank(pane, window));
        runtime.emit_state(StateUpdate::Full { state: ready });
        // The run never met MIN_HEALTHY_RUN, but its usable pane was served.
        assert!(!host.can_retry_creation(false));
    }
}

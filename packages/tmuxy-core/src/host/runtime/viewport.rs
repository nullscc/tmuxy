//! A sizing loan is bounded by the web stream that requested it.

use super::*;

impl SessionRuntime {
    /// Register the lifetime of a web stream for explicit viewport loans.
    pub fn register_viewport_client(&self, client: ClientId) {
        self.viewport_clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(client)
            .or_default();
    }

    pub(crate) async fn set_viewport_owner(
        &self,
        client: ClientId,
        window: crate::WindowId,
        size: Option<(u32, u32)>,
    ) -> Result<(), CommandError> {
        let size = match size {
            Some((cols, rows)) if cols == 0 || rows == 0 || cols > 1000 || rows > 500 => {
                return Err(CommandError::invalid("Invalid mobile terminal size"));
            }
            Some((cols, rows)) => Some(crate::client_size::clamp_client_size(cols, rows)),
            None => None,
        };
        let tx = self.channel().await?;
        let slot = tx
            .reserve()
            .await
            .map_err(|_| CommandError::unavailable("tmux monitor connection ended"))?;
        let (reply, answer) = tokio::sync::oneshot::channel();
        {
            // Queue the claim under the same lock that removes the stream.
            // A POST validated before disconnect either precedes its cleanup
            // on this channel or is refused; it cannot recreate the loan.
            let mut clients = self
                .viewport_clients
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let registered = clients.get_mut(&client).ok_or_else(|| {
                CommandError::unavailable("mobile sizing needs a live web stream")
            })?;
            *registered |= size.is_some();
            slot.send(MonitorCommand::SetViewportOwner {
                client,
                window,
                size,
                reply,
            });
        }
        answer
            .await
            .map_err(|_| CommandError::unavailable("tmux monitor connection ended"))?
            .into_result()
            .map(drop)
    }

    pub(super) async fn release_viewport_client(&self, client: ClientId) {
        let had_loan = self
            .viewport_clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&client)
            .unwrap_or(false);
        if had_loan {
            if let Some(tx) = self.tx_now() {
                let _ = tx
                    .send(MonitorCommand::ReleaseMobileViewports { client })
                    .await;
            }
        }
    }
}

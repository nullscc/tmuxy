#![allow(clippy::unwrap_used)]

use super::*;

#[test]
fn an_accepted_claim_with_a_terminal_policy_refusal_releases_once() {
    for failed_policy in [Some("manual|"), None] {
        let now = Instant::now();
        let mut core = MonitorCore::<u32>::new("work", "tmux", now);
        core.watch_native_sizes(now);
        let id = WindowId::from_number(7);
        let size = (46, 24);
        let nonce = "0123456789abcdef0123456789abcdef";
        let mut commands = Vec::new();

        // A passive report at this very size was already declined.
        core.native_sizes
            .as_mut()
            .unwrap()
            .leases
            .reply(id.clone(), Some("manual|"));
        assert_eq!(
            core.viewport_resize(&id, size, None, now, &mut commands),
            ViewportResize::Declined,
        );
        core.native_sizes.as_mut().unwrap().incipient_mobile.insert(
            nonce.to_owned(),
            (
                id.clone(),
                MobileViewport {
                    client: 7,
                    nonce: nonce.to_owned(),
                    size,
                    achieved: false,
                    proof_pending: false,
                },
            ),
        );
        assert!(core.finish_mobile_claim(nonce, true, &mut Vec::new()));
        let target = WindowSize {
            id: id.clone(),
            size,
            viewport: true,
            mobile: Some(nonce.to_owned()),
        };
        assert!(!core.queue_viewport_resize(&target, now, &mut commands));
        assert!(commands.iter().any(|line| line.contains("show-options")));
        assert!(!commands
            .iter()
            .any(|line| line.contains("claim was released")));
        commands.clear();

        // An operator resized before the queued loan could be applied, or
        // tmux never answered the policy read at all.
        core.native_sizes
            .as_mut()
            .unwrap()
            .leases
            .reply(id, failed_policy);
        assert!(!core.queue_viewport_resize(&target, now, &mut commands));
        assert!(commands.iter().any(|line| {
            line.contains(&format!("*-{nonce}"))
                && !line.contains(&format!("#{{!=:#{{{MOBILE_GRID}}},46x24}}"))
                && line.contains("claim was released")
                && !line.contains("resizew")
        }));
        assert!(core.resize_attempts.is_empty());
        commands.clear();
        assert!(!core.queue_viewport_resize(&target, now, &mut commands));
        assert!(commands.is_empty(), "the terminal refusal is reported once");
    }
}

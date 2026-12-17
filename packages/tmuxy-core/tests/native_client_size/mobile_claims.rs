//! Mobile loans across moved and newly created tabs, and their recovery edges.

use super::{
    attach_native, claim_window, claim_window_id, common, install_native_reclaim,
    report_phone_viewport, window_size, WindowId, DEADLINE,
};
use tmuxy_core::control_mode::{ControlModeConnection, ControlModeEvent};

pub(super) async fn check_mobile_window_move(server: &common::ScratchServer) {
    let source = server.attach("move-source", false).await;
    let destination = server.attach("move-destination", false).await;
    source.state().await;
    destination.state().await;
    report_phone_viewport(&destination).await;
    let id = source
        .ask("display-message -p '#{window_id}'")
        .await
        .into_result()
        .unwrap();
    claim_window(&source, 7).await.unwrap();
    common::wait_until("the source phone to size its tab", DEADLINE, || async {
        window_size(&source).await == "46x24"
    })
    .await;
    source
        .ask(&format!("move-window -s {id} -t '=move-destination:'"))
        .await
        .into_result()
        .unwrap();
    common::wait_until(
        "the moved tab to follow its destination instead of the old phone",
        DEADLINE,
        || async {
            destination
                .ask(&format!("display-message -p -t {id} '#{{window_id}} #{{window_width}}x#{{window_height}} #{{@tmuxy-mobile-viewport}}'"))
                .await.into_result().is_ok_and(|report| report.trim() == format!("{id} 80x24"))
        },
    ).await;
    assert_ne!(
        source
            .ask("display-message -p '#{window_id}'")
            .await
            .into_result()
            .unwrap(),
        id,
        "the old controller stayed attached on its original session",
    );
}

async fn raw_window_size(raw: &mut ControlModeConnection) -> String {
    raw.send_commands(&[
        "display-message -p 'proof:#{window_width}x#{window_height}:#{window-size}:#{@tmuxy-mobile-viewport}:#{@tmuxy-viewport-lease}:#{@tmuxy-mobile-grid}'",
    ])
    .await
    .unwrap();
    tokio::time::timeout(DEADLINE, async {
        while let Some(event) = raw.recv().await {
            if let ControlModeEvent::CommandResponse {
                output,
                success: true,
            } = event
            {
                if let Some(value) = output.trim().strip_prefix("proof:") {
                    return value.to_string();
                }
            }
        }
        panic!("raw control-mode observer closed");
    })
    .await
    .unwrap()
}

pub(super) async fn check_reclaim_without_monitor(
    server: &common::ScratchServer,
    session: &str,
    manual: bool,
) {
    let (_terminal, _native) = attach_native(server, session, 160, 48);
    common::wait_until(
        "the native terminal to attach before starting the controller",
        DEADLINE,
        || {
            let native = server.tmux(&[
                "list-clients",
                "-t",
                session,
                "-F",
                "#{client_width}x#{client_height}",
            ]);
            async move { native == "160x48" }
        },
    )
    .await;
    let monitor = server.attach(session, false).await;
    monitor.state().await;
    install_native_reclaim(&monitor).await;
    monitor
        .ask("set-option -w window-size smallest")
        .await
        .into_result()
        .unwrap();
    claim_window(&monitor, 9).await.unwrap();
    common::wait_until("the phone to size the tab", DEADLINE, || async {
        monitor
            .ask("display-message -p '#{window_width}x#{window_height}:#{@tmuxy-mobile-grid}'")
            .await
            .into_result()
            .is_ok_and(|result| result == "46x24:46x24")
    })
    .await;
    drop(monitor);

    // A raw control-mode reader performs no sizing; no monitor can restore
    // the old policy for this session. Only the real native keybinding can.
    let mut raw = ControlModeConnection::connect(session, None, None, true, None, None)
        .await
        .unwrap();
    raw.send_commands(&["refresh-client -f ignore-size"])
        .await
        .unwrap();
    assert!(raw_window_size(&mut raw).await.starts_with("46x24:manual:"));
    let expected = if manual {
        raw.send_commands(&["resize-window -x 112 -y 29"])
            .await
            .unwrap();
        "112x29:manual:::"
    } else {
        "160x47:smallest:::"
    };
    // Invoke the same shipped command alias used by the native binding,
    // without a monitor to help. The ordinary case above tests real F8.
    raw.send_commands(&["tmuxy-desktop-width"]).await.unwrap();
    let deadline = tokio::time::Instant::now() + DEADLINE;
    loop {
        let size = raw_window_size(&mut raw).await;
        if size == expected {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "native reclaim stayed at {size}"
        );
    }
}

pub(super) async fn check_matching_grid_is_claimed(server: &common::ScratchServer) {
    let (terminal, _native) = attach_native(server, "matching-viewport", 46, 25);
    let monitor = server.attach("matching-viewport", false).await;
    monitor.state().await;
    common::wait_until(
        "a native window already at the mobile size",
        DEADLINE,
        || async { window_size(&monitor).await == "46x24" },
    )
    .await;
    claim_window(&monitor, 10).await.unwrap();
    common::wait_until(
        "the already matching window to establish a real lease",
        DEADLINE,
        || async {
            monitor
                .ask("display-message -p '#{window-size}:#{@tmuxy-mobile-grid}'")
                .await
                .into_result()
                .is_ok_and(|report| report == "manual:46x24")
        },
    )
    .await;
    terminal.resize(pty_process::Size::new(48, 160)).unwrap();
    assert_eq!(window_size(&monitor).await, "46x24");
    monitor
        .ask("tmuxy-desktop-width")
        .await
        .into_result()
        .unwrap();
    common::wait_until(
        "native sizing to resume after releasing the matching loan",
        DEADLINE,
        || async { window_size(&monitor).await == "160x47" },
    )
    .await;
}

pub(super) async fn check_replacement_keeps_manual_resize(server: &common::ScratchServer) {
    let (_terminal, _native) = attach_native(server, "transfer-viewport", 160, 48);
    let monitor = server.attach("transfer-viewport", false).await;
    monitor.state().await;
    install_native_reclaim(&monitor).await;
    let geometry = "display-message -p '#{window_width}x#{window_height}:#{window-size}:#{@tmuxy-mobile-viewport}:#{@tmuxy-viewport-lease}:#{@tmuxy-mobile-grid}'";
    for reclaim in ["", "; tmuxy-desktop-width"] {
        claim_window(&monitor, 7).await.unwrap();
        common::wait_until(
            "the incumbent phone to establish its grid",
            DEADLINE,
            || async {
                monitor
                    .ask(geometry)
                    .await
                    .into_result()
                    .is_ok_and(|value| {
                        value.starts_with("46x24:manual:") && value.ends_with(":46x24")
                    })
            },
        )
        .await;
        monitor
            .ask("set-option -wF @test-incumbent '#{@tmuxy-mobile-viewport}'")
            .await
            .into_result()
            .unwrap();
        // Test-only window hook: schedule the real manual resize in tmux's
        // queue behind the second claim's ACK, before its sizing can run.
        monitor.ask(&format!(
            "set-hook -w 'after-display-message[1311]' {{ \
              if-shell -F '#{{&&:#{{@tmuxy-mobile-viewport}},#{{!=:#{{@tmuxy-mobile-viewport}},#{{@test-incumbent}}}}}}' \
              {{ set-hook -wu 'after-display-message[1311]' ; resize-window -x 112 -y 29 {reclaim} }} }}"
        )).await.into_result().unwrap();
        claim_window(&monitor, 8).await.unwrap();
        common::wait_until(
            "the manual resize behind the ACK to survive",
            DEADLINE,
            || async {
                monitor
                    .ask(geometry)
                    .await
                    .into_result()
                    .is_ok_and(|value| value == "112x29:manual:::")
            },
        )
        .await;
        monitor
            .ask("set-option -qwu @test-incumbent ; set-option -wu window-size")
            .await
            .into_result()
            .unwrap();
    }
}

pub(super) async fn check_passive_lease_keeps_manual_resize(
    monitor: &common::Monitor,
    window: WindowId,
) {
    let geometry = format!(
        "display-message -p -t {window} '#{{window_width}}x#{{window_height}}:#{{window-size}}:#{{@tmuxy-mobile-viewport}}:#{{@tmuxy-viewport-lease}}:#{{@tmuxy-mobile-grid}}'"
    );
    common::wait_until(
        "the passive background lease to record its own grid",
        DEADLINE,
        || async {
            monitor
                .ask(&geometry)
                .await
                .into_result()
                .is_ok_and(|report| {
                    report.starts_with("80x24:manual::") && report.ends_with(":80x24")
                })
        },
    )
    .await;
    monitor
        .ask(&format!("resize-window -t {window} -x 112 -y 29"))
        .await
        .into_result()
        .unwrap();
    assert!(
        claim_window_id(monitor, 3, window.clone()).await.is_err(),
        "a first phone claim must not take over a manually resized passive lease",
    );
    common::wait_until(
        "the operator's background sizing to remain manual",
        DEADLINE,
        || async {
            monitor
                .ask(&geometry)
                .await
                .into_result()
                .is_ok_and(|report| report == "112x29:manual:::")
        },
    )
    .await;
    // End the operator's manual choice so the parent scenario can later
    // verify passive resizing after the desktop leaves.
    monitor
        .ask(&format!("set-option -wu -t {window} window-size"))
        .await
        .into_result()
        .unwrap();
}

pub(super) async fn check_unavailable_grid_releases_loan(server: &common::ScratchServer) {
    let (_terminal, _native) = attach_native(server, "clamped-viewport", 160, 48);
    let monitor = server.attach("clamped-viewport", false).await;
    monitor.state().await;
    common::wait_until(
        "the desktop-sized window to fit the split fixture",
        DEADLINE,
        || async { window_size(&monitor).await == "160x47" },
    )
    .await;
    // A row of 26 panes and their dividers cannot fit the phone's 46 cells.
    for _ in 1..26 {
        monitor
            .ask("split-window -h -d 'sleep 60' ; select-layout even-horizontal")
            .await
            .into_result()
            .unwrap();
    }
    let count = monitor
        .ask("list-panes -F '#{pane_id}'")
        .await
        .into_result()
        .unwrap()
        .lines()
        .count();
    assert_eq!(count, 26);
    claim_window(&monitor, 11).await.unwrap();
    common::wait_until(
        "a nonfatal notice that the phone width could not fit",
        DEADLINE,
        || async {
            monitor
                .recorder
                .messages
                .lock()
                .unwrap()
                .iter()
                .any(|message| message.contains("layout cannot fit"))
        },
    )
    .await;
    common::wait_until("the impossible claim to return sizing to the desktop", DEADLINE, || async {
        monitor.ask("display-message -p '#{window_width}x#{window_height}:#{@tmuxy-mobile-viewport}:#{@tmuxy-viewport-lease}:#{@tmuxy-mobile-grid}'")
            .await.into_result().is_ok_and(|result| result == "160x47:::")
    }).await;
}

pub(super) async fn check_new_tab_can_be_claimed(server: &common::ScratchServer) {
    let monitor = server.attach("move-source", false).await;
    let previous = monitor.state().await.active_window_id;
    report_phone_viewport(&monitor).await;
    tmuxy_core::host::run_with_output(&monitor.tx, "new-window -n browser-tab")
        .await
        .unwrap();
    common::wait_until(
        "the browser-created tab to become active in the monitor",
        DEADLINE,
        || async {
            let window = monitor.state().await.active_window_id;
            window.is_some() && window != previous
        },
    )
    .await;
    assert_ne!(
        monitor
            .ask("display-message -p '#{window-size}:#{@tmuxy-viewport-lease}'")
            .await
            .into_result()
            .unwrap(),
        "manual:",
        "tab creation must not make the window manual without a lease",
    );
    claim_window(&monitor, 12).await.unwrap();
    common::wait_until("the phone to claim the new tab", DEADLINE, || async {
        window_size(&monitor).await == "46x24"
    })
    .await;
    monitor
        .ask("set-option -w @tmuxy-window-type float")
        .await
        .into_result()
        .unwrap();
    common::wait_until(
        "retagging the window to release the phone's claim",
        DEADLINE,
        || async {
            monitor
                .ask("display-message -p '#{@tmuxy-window-type}:#{@tmuxy-mobile-viewport}'")
                .await
                .into_result()
                .is_ok_and(|report| report == "float:")
        },
    )
    .await;
    assert!(claim_window(&monitor, 12).await.is_err());
}

//! A real terminal client on a scratch socket keeps its geometry when a
//! phone's viewport reaches the same window over the monitor.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::time::Duration;

use tmuxy_core::control_mode::MonitorCommand;
use tmuxy_core::WindowId;
use tokio::io::AsyncWriteExt;

mod common;
#[path = "native_client_size/mobile_claims.rs"]
mod mobile_claims;

use mobile_claims::{
    check_matching_grid_is_claimed, check_mobile_window_move, check_new_tab_can_be_claimed,
    check_passive_lease_keeps_manual_resize, check_reclaim_without_monitor,
    check_replacement_keeps_manual_resize, check_unavailable_grid_releases_loan,
};

const WINDOW_SIZE: &str = "display-message -p '#{window_width}x#{window_height}'";
const DEADLINE: Duration = Duration::from_secs(10);

async fn window_size(monitor: &common::Monitor) -> String {
    monitor.ask(WINDOW_SIZE).await.into_result().unwrap()
}

async fn window_sizes(monitor: &common::Monitor) -> String {
    monitor
        .ask("list-windows -F '#{window_width}x#{window_height}'")
        .await
        .into_result()
        .unwrap()
}

#[allow(
    clippy::disallowed_methods,
    reason = "scratch test emulates an independent tmux terminal"
)]
fn attach_native(
    server: &common::ScratchServer,
    session: &str,
    cols: u16,
    rows: u16,
) -> (pty_process::Pty, tokio::process::Child) {
    let (terminal, pts) = pty_process::open().expect("test terminal");
    terminal.resize(pty_process::Size::new(rows, cols)).unwrap();
    let native = pty_process::Command::new(tmuxy_core::session::tmux_path())
        .args(["-L", &server.socket, "attach-session", "-t", session])
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .env("TERM", "xterm-256color")
        .kill_on_drop(true)
        .spawn(pts)
        .expect("native tmux client");
    (terminal, native)
}

fn server_with_windows() -> common::ScratchServer {
    let server = common::ScratchServer::process_wide("native-client-size");
    server.tmux(&[
        "-f",
        "/dev/null",
        "new-session",
        "-d",
        "-s",
        "work",
        "-x",
        "160",
        "-y",
        "47",
        "sleep 60",
    ]);
    server.tmux(&["set-environment", "-g", "-u", "TMUX_SOCKET"]);
    server.tmux(&["set-option", "-g", "prefix", "C-a"]);
    server.tmux(&["set-option", "-gw", "window-size", "latest"]);
    server.tmux(&["set-option", "-t", "work", "status", "on"]);
    server.tmux(&["set-option", "-t", "work", "default-size", "160x47"]);
    server.tmux(&["new-window", "-d", "-t", "work:", "sleep 60"]);
    server.tmux(&["new-session", "-d", "-s", "linked", "-t", "work"]);
    server.tmux(&[
        "new-session",
        "-d",
        "-x",
        "132",
        "-y",
        "36",
        "-s",
        "phone-only",
        "sleep 60",
    ]);
    server.tmux(&[
        "set-option",
        "-w",
        "-t",
        "phone-only:",
        "window-size",
        "largest",
    ]);
    server.tmux(&["new-session", "-d", "-s", "operator-manual", "sleep 60"]);
    server.tmux(&[
        "resize-window",
        "-t",
        "operator-manual:",
        "-x",
        "111",
        "-y",
        "31",
    ]);
    for name in [
        "move-source",
        "move-destination",
        "lost-controller",
        "lost-manual",
        "matching-viewport",
        "transfer-viewport",
        "clamped-viewport",
    ] {
        server.tmux(&["new-session", "-d", "-s", name, "sleep 60"]);
    }
    server.tmux(&["new-window", "-d", "-t", "move-source:", "sleep 60"]);
    server
}

async fn report_phone_viewport(monitor: &common::Monitor) {
    monitor
        .send(MonitorCommand::ResizeWindow {
            cols: 80,
            rows: 24,
            fixed: false,
        })
        .await;
}

async fn claim_window(
    monitor: &common::Monitor,
    client: u64,
) -> Result<(), tmuxy_core::CommandError> {
    let window: WindowId = monitor
        .ask("display-message -p '#{window_id}'")
        .await
        .into_result()
        .unwrap()
        .parse()
        .unwrap();
    claim_window_id(monitor, client, window).await
}

async fn claim_window_id(
    monitor: &common::Monitor,
    client: u64,
    window: WindowId,
) -> Result<(), tmuxy_core::CommandError> {
    let (reply, answer) = tokio::sync::oneshot::channel();
    monitor
        .send(MonitorCommand::SetViewportOwner {
            client,
            window,
            size: Some((46, 24)),
            reply,
        })
        .await;
    tokio::time::timeout(DEADLINE, answer)
        .await
        .unwrap()
        .unwrap()
        .into_result()
        .map(drop)
}

async fn install_native_reclaim(monitor: &common::Monitor) {
    let alias = include_str!("../assets/tmuxy.essentials.conf")
        .lines()
        .find(|line| line.contains("tmuxy-desktop-width="))
        .expect("the shipped native width command");
    let binding = include_str!("../assets/tmuxy.defaults.conf")
        .lines()
        .find(|line| line.starts_with("bind F8 "))
        .expect("the shipped native width shortcut");
    for line in [alias, binding] {
        monitor.ask(line).await.into_result().unwrap();
    }
}

async fn check_native_first(server: &common::ScratchServer) {
    let (mut terminal, mut native) = attach_native(server, "work", 160, 48);
    common::wait_until("the native terminal to attach", DEADLINE, || {
        let size = server.tmux(&[
            "list-clients",
            "-t",
            "work",
            "-F",
            "#{client_width}x#{client_height}",
        ]);
        async move { size == "160x48" }
    })
    .await;

    let monitor = server.attach("work", false).await;
    assert_eq!(
        window_size(&monitor).await,
        "160x47",
        "the monitor's attach keeps the native window size"
    );
    report_phone_viewport(&monitor).await;
    assert_eq!(
        window_sizes(&monitor).await,
        "160x47\n160x47",
        "the phone keeps both windows' native size"
    );

    let linked = server.attach("linked", false).await;
    report_phone_viewport(&linked).await;
    assert_eq!(
        window_sizes(&linked).await,
        "160x47\n160x47",
        "the grouped session shares both native windows"
    );

    install_native_reclaim(&monitor).await;
    let windows = monitor
        .ask("list-windows -F '#{window_id}'")
        .await
        .into_result()
        .unwrap();
    let background = windows.lines().nth(1).unwrap();
    claim_window(&monitor, 1).await.unwrap();
    common::wait_until(
        "only the selected tab to fit the phone",
        DEADLINE,
        || async { window_sizes(&linked).await == "46x24\n160x47" },
    )
    .await;
    claim_window_id(&monitor, 1, background.parse().unwrap())
        .await
        .unwrap();
    common::wait_until(
        "a new claim from the same phone to release its other tab",
        DEADLINE,
        || async { window_sizes(&linked).await == "160x47\n46x24" },
    )
    .await;
    claim_window(&monitor, 1).await.unwrap();
    common::wait_until(
        "the phone to claim the selected tab and return the other to native policy",
        DEADLINE,
        || async {
            window_size(&linked).await == "46x24"
                && monitor.ask(&format!("display-message -p -t {background} '#{{window-size}}:#{{@tmuxy-mobile-viewport}}:#{{@tmuxy-viewport-lease}}'"))
                    .await.into_result().is_ok_and(|report| report == "latest::")
        },
    )
    .await;
    // The desktop really presses the shipped keyboard shortcut. Both
    // clients remain attached to the same pane.
    terminal.write_all(b"\x01\x1b[19~").await.unwrap();
    common::wait_until(
        "the native shortcut to restore the wide grid",
        DEADLINE,
        || async { window_size(&linked).await == "160x47" },
    )
    .await;

    claim_window(&monitor, 1).await.unwrap();
    common::wait_until("the phone to be able to reclaim", DEADLINE, || async {
        window_size(&monitor).await == "46x24"
    })
    .await;
    monitor
        .send(MonitorCommand::ReleaseMobileViewports { client: 1 })
        .await;
    common::wait_until(
        "the desktop to regain sizing when the phone leaves",
        DEADLINE,
        || async { window_size(&linked).await == "160x47" },
    )
    .await;

    claim_window(&monitor, 1).await.unwrap();
    common::wait_until(
        "the phone to size the tab before an operator resize",
        DEADLINE,
        || async { window_size(&monitor).await == "46x24" },
    )
    .await;
    let _ = monitor.state().await;
    monitor
        .ask("resize-window -x 112 -y 29")
        .await
        .into_result()
        .unwrap();
    assert!(
        claim_window(&monitor, 2).await.is_err(),
        "a second phone may not claim over a native manual resize"
    );
    common::wait_until("the operator's resize to own the manual grid", DEADLINE, || async {
        monitor.ask("display-message -p '#{window_width}x#{window_height}:#{window-size}:#{@tmuxy-mobile-viewport}:#{@tmuxy-viewport-lease}'")
            .await.into_result().is_ok_and(|report| report == "112x29:manual::")
    }).await;
    monitor
        .ask("set-option -wu window-size")
        .await
        .into_result()
        .unwrap();

    let lost = server.attach("work", false).await;
    lost.state().await;
    claim_window(&lost, 2).await.unwrap();
    common::wait_until(
        "the second controller to claim the window",
        DEADLINE,
        || async { window_size(&lost).await == "46x24" },
    )
    .await;
    // Abruptly lose the controller without the graceful shutdown command.
    // Other monitors must discard its stale claim and restore native sizing.
    drop(lost);
    common::wait_until(
        "the linked monitor to release an orphaned claim",
        DEADLINE,
        || async { window_size(&linked).await == "160x47" },
    )
    .await;

    monitor
        .ask(&format!(
            "set-option -w -t {background} aggressive-resize on"
        ))
        .await
        .into_result()
        .unwrap();
    common::wait_until(
        "only the background window with aggressive-resize to use the browser viewport",
        DEADLINE,
        || async { window_sizes(&linked).await == "160x47\n80x24" },
    )
    .await;

    check_passive_lease_keeps_manual_resize(&monitor, background.parse().unwrap()).await;
    check_phone_first(server, &monitor).await;

    terminal.resize(pty_process::Size::new(38, 124)).unwrap();
    common::wait_until(
        "the window to follow the resized native client",
        DEADLINE,
        || async { window_size(&monitor).await == "124x37" },
    )
    .await;

    native.kill().await.unwrap();
    common::wait_until(
        "both windows to return to the phone's dimensions",
        DEADLINE,
        || async { window_sizes(&monitor).await == "80x24\n80x24" },
    )
    .await;
}

async fn check_phone_first(server: &common::ScratchServer, observer: &common::Monitor) {
    let mut phone = server.attach("phone-only", false).await;
    report_phone_viewport(&phone).await;
    common::wait_until(
        "a session without native viewers to use the phone viewport",
        DEADLINE,
        || async { window_size(&phone).await == "80x24" },
    )
    .await;
    phone
        .ask("set-option -w window-size smallest")
        .await
        .into_result()
        .unwrap();
    phone
        .send(MonitorCommand::ResizeWindow {
            cols: 84,
            rows: 25,
            fixed: false,
        })
        .await;
    common::wait_until(
        "the browser to resize again after the operator edits policy",
        DEADLINE,
        || async { window_size(&phone).await == "84x25" },
    )
    .await;

    let (terminal, _native) = attach_native(server, "phone-only", 146, 42);
    common::wait_until(
        "a native terminal to take over the phone-first window",
        DEADLINE,
        || async { window_size(&phone).await == "146x41" },
    )
    .await;
    assert_eq!(
        phone
            .ask("show-options -wv window-size")
            .await
            .into_result()
            .unwrap(),
        "smallest",
        "the operator's latest local policy returns with the native client",
    );
    check_fixed_override(&phone).await;
    phone.send(MonitorCommand::Shutdown).await;
    phone.finished().await;
    terminal.resize(pty_process::Size::new(35, 121)).unwrap();
    common::wait_until(
        "the desktop to resize after all web viewers leave",
        DEADLINE,
        || async {
            observer
                .ask("display-message -pt '=phone-only:' '#{window_width}x#{window_height}'")
                .await
                .into_result()
                .unwrap()
                == "121x34"
        },
    )
    .await;
}

async fn check_fixed_override(monitor: &common::Monitor) {
    monitor
        .send(MonitorCommand::ResizeWindow {
            cols: 80,
            rows: 24,
            fixed: true,
        })
        .await;
    assert!(
        claim_window(monitor, 1).await.is_err(),
        "a fixed policy refuses an explicit loan"
    );
    common::wait_until(
        "the explicit fixed mode to override the native size",
        DEADLINE,
        || async { window_size(monitor).await == "80x24" },
    )
    .await;
    report_phone_viewport(monitor).await;
    common::wait_until(
        "the automatic mode to hand sizing back to the native terminal",
        DEADLINE,
        || async { window_size(monitor).await == "146x41" },
    )
    .await;
}

async fn check_operator_manual(server: &common::ScratchServer) {
    let mut browser = server.attach("operator-manual", false).await;
    browser.state().await;
    report_phone_viewport(&browser).await;
    assert!(
        claim_window(&browser, 1).await.is_err(),
        "a manual grid refuses an explicit loan"
    );
    assert_eq!(
        window_size(&browser).await,
        "111x31",
        "the phone does not override an operator's manual sizing"
    );
    browser.send(MonitorCommand::Shutdown).await;
    browser.finished().await;
    assert_eq!(
        server.tmux(&[
            "show-options",
            "-wqv",
            "-t",
            "operator-manual:",
            "window-size"
        ]),
        "manual"
    );
}

#[tokio::test]
async fn mobile_and_native_reclaim_the_shared_window_without_detaching() {
    let server = server_with_windows();
    check_operator_manual(&server).await;
    check_reclaim_without_monitor(&server, "lost-controller", false).await;
    check_reclaim_without_monitor(&server, "lost-manual", true).await;
    check_replacement_keeps_manual_resize(&server).await;
    check_mobile_window_move(&server).await;
    check_new_tab_can_be_claimed(&server).await;
    check_native_first(&server).await;
    check_matching_grid_is_claimed(&server).await;
    check_unavailable_grid_releases_loan(&server).await;
}

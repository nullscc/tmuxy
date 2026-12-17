//! A real terminal client on a scratch socket keeps its geometry when a
//! phone's viewport reaches the same window over the monitor.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::time::Duration;

use tmuxy_core::control_mode::MonitorCommand;

mod common;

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

async fn check_native_first(server: &common::ScratchServer) {
    let (terminal, mut native) = attach_native(server, "work", 160, 48);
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
async fn a_terminal_and_phone_share_the_window_size_without_taking_it_over() {
    let server = server_with_windows();
    check_operator_manual(&server).await;
    check_native_first(&server).await;
}

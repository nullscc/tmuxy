#![cfg(unix)]
#![allow(clippy::disallowed_methods, clippy::expect_used, clippy::unwrap_used)]

use std::time::Duration;

use reqwest::{Client, Response};
use serde_json::{json, Value};

#[path = "../../tmuxy-core/tests/common/mod.rs"]
mod common;
use common::{wait_until, ScratchServer};

const DEADLINE: Duration = Duration::from_secs(15);

async fn browser_connection(mut stream: Response) -> (u64, Response) {
    let mut buffer = Vec::new();
    loop {
        buffer.extend_from_slice(&stream.chunk().await.unwrap().expect("open event stream"));
        while let Some(end) = buffer.windows(2).position(|bytes| bytes == b"\n\n") {
            let record = std::str::from_utf8(&buffer[..end]).unwrap();
            if record.lines().any(|line| line == "event: connection-info") {
                let data = record.lines().find_map(|line| line.strip_prefix("data: "));
                let data: Value = serde_json::from_str(data.unwrap()).unwrap();
                return (data["data"]["connection_id"].as_u64().unwrap(), stream);
            }
            buffer.drain(..end + 2);
        }
    }
}

async fn web_command(client: &Client, url: &str, session: &str, id: u64, body: Value) -> Value {
    let answer = client
        .post(format!("{url}/commands?session={session}"))
        .header("x-connection-id", id)
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .unwrap();
    let status = answer.status();
    let body = answer.text().await.unwrap();
    assert!(status.is_success(), "{status} {body}");
    serde_json::from_str(&body).expect("command's JSON response")
}

#[tokio::test]
async fn sigterm_returns_every_watched_windows_size_policy_before_the_server_exits() {
    let scratch = ScratchServer::new("graceful-stop");
    for session in ["first", "second"] {
        scratch.tmux(&["-f", "/dev/null", "new-session", "-d", "-s", session]);
        scratch.tmux(&["set-environment", "-g", "-u", "TMUX_SOCKET"]);
        scratch.tmux(&["set-option", "-w", "-t", session, "window-size", "largest"]);
    }

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let url = format!("http://{address}");
    let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_tmuxy-server"))
        .args(["--host", "127.0.0.1", "--port", &address.port().to_string()])
        .env("TMUX_SOCKET", &scratch.socket)
        .env("TMUXY_STATE_DIR", scratch.home.join("state"))
        .env("TMUXY_DATA_DIR", scratch.home.join("data"))
        .env("XDG_CONFIG_HOME", scratch.home.join("config"))
        .env("TMUXY_START_DIR", &scratch.home)
        .env("TMUXY_NO_DESKTOP_ENTRY", "1")
        .env("TMUXY_NO_TRACE", "1")
        .env("RUST_LOG", "warn")
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .env_remove("TMUXY_PASSWORD")
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    wait_until("the web server to start listening", DEADLINE, || async {
        tokio::net::TcpStream::connect(address).await.is_ok()
    })
    .await;
    let client = Client::builder().no_proxy().build().unwrap();
    let streams = tokio::time::timeout(DEADLINE, async {
        let mut streams = Vec::new();
        for session in ["first", "second"] {
            let events = format!("{url}/events?session={session}");
            let stream = client.get(&events).send().await.unwrap().error_for_status().unwrap();
            let (id, stream) = browser_connection(stream).await;
            web_command(&client, &url, session, id, json!({
                "cmd": "get_initial_state", "args": {"cols": 112, "rows": 28}
            })).await;
            wait_until(&format!("tmux to grant the viewport lease on {session}"), DEADLINE, || async {
                let policy = web_command(&client, &url, session, id, json!({
                    "cmd": "query_tmux", "args": {"command": format!("show-options -wv -t {session}:0 window-size")}
                })).await;
                policy["result"].as_str().map(str::trim) == Some("manual")
            }).await;
            streams.push(stream);
        }
        streams
    }).await.expect("both browser monitors took control of the window size");

    let pid = nix::unistd::Pid::from_raw(server.id().unwrap().try_into().unwrap());
    nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGTERM).unwrap();
    let exit = tokio::time::timeout(DEADLINE, server.wait())
        .await
        .expect("server exited while browsers were still connected")
        .unwrap();
    assert!(exit.success());
    drop(streams);

    for session in ["first", "second"] {
        assert_eq!(
            scratch.tmux(&["show-options", "-wv", "-t", session, "window-size"]),
            "largest",
            "{session}"
        );
    }
}

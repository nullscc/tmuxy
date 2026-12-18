# Build the web server on Linux ARM64

Use this guide on a 64-bit ARM machine such as Ubuntu 24.04
(`uname -m` reports `aarch64`). The archive contains the source and both
lockfiles, not an x86 binary or a cross-compiler.

| Step | What to do on the ARM64 machine |
| --- | --- |
| Tools | Install a native C toolchain and tmux (on Ubuntu: `sudo apt install build-essential ca-certificates curl pkg-config tmux`). Install native Node.js 22 and the stable Rust toolchain (Cargo included). |
| Source | Extract the archive, then enter the top-level directory it created. |
| Frontend | Run `npm ci`, then `npm run build -w tmuxy-ui`. Do this first; the server embeds the generated frontend. |
| Web server | Run `cargo build --locked --release -p tmuxy-server`. The resulting native executable is `target/release/tmuxy-server`. |
| Check | Run `file target/release/tmuxy-server` to confirm it is AArch64, and `target/release/tmuxy-server --help` to check it starts. |

The first build needs network access for locked dependencies. For access
beyond loopback, see [SECURITY-NETWORK.md](SECURITY-NETWORK.md) before exposing
the web terminal. An existing systemd setup can keep using the same binary
path, password and allowed hosts.

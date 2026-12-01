# EasyTier Custom

[![GitHub Build Actions](https://github.com/ben4399/EasyTier-Custom/actions/workflows/build.yml/badge.svg)](https://github.com/ben4399/EasyTier-Custom/actions/workflows/build.yml)
[![GitHub CI Actions](https://github.com/ben4399/EasyTier-Custom/actions/workflows/checks.yml/badge.svg)](https://github.com/ben4399/EasyTier-Custom/actions/workflows/checks.yml)

**EasyTier Custom** is an independently maintained derivative of [EasyTier](https://github.com/EasyTier/EasyTier). It keeps the upstream Rust/Tokio core model while adding local TOML management, extended WSS/HTTP3 transports, P2P policy controls, and centralized web management.

This is not an official EasyTier release. It retains upstream history, attribution, and the **GNU LGPL v3.0** [license](LICENSE).

- [简体中文](README_CN.md)
- [Detailed modifications and compatibility](docs/CUSTOM_CHANGES.md)
- [Issues](https://github.com/ben4399/EasyTier-Custom/issues)
- [Releases](https://github.com/ben4399/EasyTier-Custom/releases)

## Downloads

Prebuilt packages are published on the [Releases](https://github.com/ben4399/EasyTier-Custom/releases) page.

Latest CI builds are available from the [EasyTier Build](https://github.com/ben4399/EasyTier-Custom/actions/workflows/build.yml) workflow. Actions artifacts expire after seven days; release assets do not expire.

## Highlights

- Local TOML configuration directory (`config.d`) that starts, stops, and reloads network instances automatically.
- Multiple configuration servers over TCP, UDP, WS, and WSS.
- Real HTTP/3 transport with TLS 1.3, plus WSS transport with SNI, path, header, and padding controls.
- HTTP3 datagram-level FEC and per-connection flow striping.
- Parallel connections, traffic disguise, and redundant-connection cleanup.
- Configurable P2P disguise policies and experimental TCP symmetric-NAT port prediction.
- Centralized web management with device grouping, core-setting delivery, network-level ACL, and topology display.

For the full list and behavior details, see [docs/CUSTOM_CHANGES.md](docs/CUSTOM_CHANGES.md).

## Components

| Component | Description |
| --- | --- |
| `easytier-core` | VPN core. Can run networks directly or connect to a configuration server. |
| `easytier-cli` | Command-line tool for inspecting and managing a running core. |
| `easytier-web` | Embedded web controller and REST API server. |
| `easytier-gui` | Tauri-based desktop application for Windows, macOS, Linux, and Android. |
| `easytier-mini` | Smaller binary with basic TCP/UDP networking. |

## Quick Start

Run a simple network with DHCP:

```bash
sudo easytier-core -d --network-name my-network --network-secret my-secret
```

Use local TOML configuration files:

```bash
easytier-core --config-dir ./config.d
```

Connect to a self-hosted web controller:

```bash
easytier-core --config-server udp://127.0.0.1:22020/admin
```

Inspect a running node:

```bash
easytier-cli node
easytier-cli peer
easytier-cli route
```

## Build

The workspace requires Rust 1.95, as declared in `rust-toolchain.toml`.

```bash
git clone https://github.com/ben4399/EasyTier-Custom.git
cd EasyTier-Custom

cargo build --release --locked -p easytier
cargo build --release --locked -p easytier-web --features embed
```

The web and GUI assets require the Node.js/pnpm toolchain. The `.github/workflows/build.yml` workflow is the reference for a complete production build.

## Publishing Builds to Releases

The repository has two publishing paths:

- **EasyTier Build**: compile binaries and optionally publish them to Releases.
- **EasyTier Release**: validate a completed build run and create a draft or published release.

To build and publish in one step:

1. Open **Actions → EasyTier Build → Run workflow**.
2. Set `publish_release` to `true`.
3. Leave `release_tag` empty for an automatic tag, or enter a unique tag such as `v2.7.0-custom-20261201`.
4. Set `release_prerelease` to `true` only for pre-releases.
5. Wait for the **Publish GitHub Release** job.

## Compatibility

Custom extensions are negotiated through versioned capability flags. Official EasyTier nodes use their existing TCP/UDP/QUIC/WS/WSS behavior when a custom extension is unavailable. Custom components should generally run the same version to use all extensions.

## License

EasyTier Custom is released under the [LGPL-3.0](LICENSE). Upstream code, history, and third-party license notices remain in place.

## Responsible Use

Use this software only for lawful purposes and only on networks and devices you are authorized to manage.

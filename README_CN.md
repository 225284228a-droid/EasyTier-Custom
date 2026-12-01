# EasyTier Custom

[![GitHub Build Actions](https://github.com/ben4399/EasyTier-Custom/actions/workflows/build.yml/badge.svg)](https://github.com/ben4399/EasyTier-Custom/actions/workflows/build.yml)
[![GitHub CI Actions](https://github.com/ben4399/EasyTier-Custom/actions/workflows/checks.yml/badge.svg)](https://github.com/ben4399/EasyTier-Custom/actions/workflows/checks.yml)

**EasyTier Custom** 是基于 [EasyTier](https://github.com/EasyTier/EasyTier) 独立维护的衍生版本。它在保留上游 Rust/Tokio 内核模型的基础上，增加了本地 TOML 管理、WSS/HTTP3 传输扩展、P2P 策略控制和集中式 Web 管理。

这不是 EasyTier 官方发行版。本项目保留上游 Git 历史、作者归属，并沿用 **GNU LGPL v3.0** [许可证](LICENSE)。

- [English](README.md)
- [完整改动说明与兼容性](docs/CUSTOM_CHANGES.md)
- [问题反馈](https://github.com/ben4399/EasyTier-Custom/issues)
- [发布页面](https://github.com/ben4399/EasyTier-Custom/releases)

## 下载

预编译安装包发布在 [Releases](https://github.com/ben4399/EasyTier-Custom/releases) 页面。

最新 CI 构建位于 [EasyTier Build](https://github.com/ben4399/EasyTier-Custom/actions/workflows/build.yml) 工作流。Actions 构建产物默认保留 7 天，Release 附件不会过期。

## 主要特性

- 使用本地 TOML 配置目录（`config.d`），自动启动、停止和重载网络实例。
- 支持通过 TCP、UDP、WS、WSS 连接多个配置服务器。
- 真正的 HTTP/3 传输（TLS 1.3）与 WSS 传输，支持 SNI、路径、请求头和 padding 控制。
- HTTP3 数据报级 FEC 和按连接分流。
- 并行连接、流量伪装和冗余连接清理。
- 可配置的 P2P 伪装策略，以及实验性 TCP 对称 NAT 端口预测打洞。
- 集中式 Web 管理，支持设备分组、核心设置下发、网络级 ACL 和拓扑展示。

完整功能与行为说明见 [docs/CUSTOM_CHANGES.md](docs/CUSTOM_CHANGES.md)。

## 组件

| 组件 | 说明 |
| --- | --- |
| `easytier-core` | 组网核心，可直接运行网络，也可连接配置服务器。 |
| `easytier-cli` | 用于查看和管理运行中核心的命令行工具。 |
| `easytier-web` | 内嵌 Web 控制器与 REST API 服务。 |
| `easytier-gui` | 基于 Tauri 的桌面应用，支持 Windows、macOS、Linux 和 Android。 |
| `easytier-mini` | 体积更小、仅提供基础 TCP/UDP 组网的二进制。 |

## 快速开始

使用 DHCP 运行简单网络：

```bash
sudo easytier-core -d --network-name my-network --network-secret my-secret
```

使用本地 TOML 配置目录：

```bash
easytier-core --config-dir ./config.d
```

连接自建 Web 控制器：

```bash
easytier-core --config-server udp://127.0.0.1:22020/admin
```

查看运行中的节点：

```bash
easytier-cli node
easytier-cli peer
easytier-cli route
```

## 构建

工作区要求 Rust 1.95，版本由 `rust-toolchain.toml` 指定。

```bash
git clone https://github.com/ben4399/EasyTier-Custom.git
cd EasyTier-Custom

cargo build --release --locked -p easytier
cargo build --release --locked -p easytier-web --features embed
```

Web 和 GUI 资源需要 Node.js/pnpm 工具链。完整的生产构建方式以 `.github/workflows/build.yml` 为准。

## 将构建发布到 Releases

仓库提供两条发布路径：

- **EasyTier Build**：编译二进制，并可选地发布到 Releases。
- **EasyTier Release**：校验已完成构建，创建 Draft 或直接发布。

一次性构建并发布：

1. 打开 **Actions → EasyTier Build → Run workflow**。
2. 将 `publish_release` 设置为 `true`。
3. `release_tag` 留空会自动生成标签，也可以填写唯一标签，例如 `v2.7.0-custom-20261201`。
4. 仅在预发布时把 `release_prerelease` 设置为 `true`。
5. 等待 **Publish GitHub Release** Job 完成。

## 兼容性

定制扩展通过版本化能力标志协商。官方 EasyTier 节点在缺少定制能力时继续使用原有 TCP/UDP/QUIC/WS/WSS 行为。定制组件通常应使用相同版本，才能使用全部扩展能力。

## 许可证

EasyTier Custom 采用 [LGPL-3.0](LICENSE) 许可发布。上游代码、历史与第三方许可证声明均予以保留。

## 使用规范

请仅将本软件用于合法用途，并确保你有权连接和管理相关网络与设备。

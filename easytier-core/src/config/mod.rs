//! Static configuration schema plus the live runtime configuration store.

#[cfg(feature = "web-client")]
pub mod api;
#[cfg(any(feature = "web-client", feature = "browser-config"))]
pub mod api_input;
#[cfg(all(
    feature = "browser-config",
    target_arch = "wasm32",
    target_os = "unknown"
))]
mod browser;
mod dhcp;
pub mod dns;
mod encryption;
pub mod gateway;
pub mod peers;
pub mod runtime;
pub mod toml;

pub use crate::proto::common::P2pDisguiseMode;
pub use dhcp::DhcpConfig;
pub(crate) use dhcp::valid_ipv6_subnet;
pub use encryption::EncryptionAlgorithm;

pub(crate) const DEFAULT_PROTOCOL: &str = "udp";

pub(crate) const DEFAULT_UDP_STUN_SERVERS: &[&str] = &[
    "txt:stun.easytier.cn",
    "stun.miwifi.com",
    "stun.chat.bilibili.com",
    "stun.hitv.com",
];
pub(crate) const DEFAULT_TCP_STUN_SERVERS: &[&str] = &[
    "txt:stun-tcp.easytier.cn",
    "stun.hot-chilli.net",
    "stun.fitauto.ru",
    "fwa.lifesizecloud.com",
    "global.turn.twilio.com",
    "turn.cloudflare.com",
    "stun.voip.blackberry.com",
    "stun.radiojar.com",
];
pub(crate) const DEFAULT_UDP_V6_STUN_SERVERS: &[&str] = &["txt:stun-v6.easytier.cn"];
pub(crate) const DEFAULT_TCP_V6_STUN_SERVERS: &[&str] = &["txt:stun-tcp-v6.easytier.cn"];

pub(crate) fn default_stun_servers(servers: &[&str]) -> Vec<String> {
    servers.iter().map(ToString::to_string).collect()
}

use std::{
    collections::{BTreeSet, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    net::IpAddr,
};

use anyhow::Context as _;
use base64::{Engine as _, prelude::BASE64_STANDARD};
use easytier_proto::{CollectionExt, common as common_pb, core_config as pb};
use optionize::Optionizable;
use serde::{Deserialize, Serialize};
use url::Url;

pub type PeerId = u32;

pub type NetworkSecretDigest = [u8; 32];

/// Host capabilities used by the portable mapped-listener validation rule.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MappedListenerPolicy {
    implicit_port_schemes: BTreeSet<String>,
}

impl MappedListenerPolicy {
    pub fn new<I, S>(implicit_port_schemes: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            implicit_port_schemes: implicit_port_schemes
                .into_iter()
                .map(Into::into)
                .map(|scheme: String| scheme.to_ascii_lowercase())
                .collect(),
        }
    }

    pub fn validate(&self, url: &Url) -> anyhow::Result<()> {
        if url.port().is_none() && !self.implicit_port_schemes.contains(url.scheme()) {
            anyhow::bail!("mapped listener port is missing: {}", url);
        }

        Ok(())
    }

    pub fn parse_urls(&self, mapped_listeners: &[String]) -> anyhow::Result<Vec<Url>> {
        mapped_listeners
            .iter()
            .map(|value| {
                let url: Url = value
                    .parse()
                    .with_context(|| format!("mapped listener is not a valid url: {}", value))?;
                self.validate(&url)?;
                Ok(url)
            })
            .collect()
    }
}

/// Completes and validates the portable secure-mode key configuration.
pub fn normalize_secure_mode_config(
    mut config: common_pb::SecureModeConfig,
) -> anyhow::Result<common_pb::SecureModeConfig> {
    if !config.enabled {
        return Ok(config);
    }

    let private_key = if config.local_private_key.is_none() {
        let private = x25519_dalek::StaticSecret::random_from_rng(rand::rngs::OsRng);
        config.local_private_key = Some(BASE64_STANDARD.encode(private.as_bytes()));
        private
    } else {
        config.private_key()?
    };
    let generated_public_key = x25519_dalek::PublicKey::from(&private_key);
    let generated_public_key = BASE64_STANDARD.encode(generated_public_key.as_bytes());

    match config.local_public_key.as_ref() {
        None => config.local_public_key = Some(generated_public_key),
        Some(configured_public_key) => {
            config.public_key()?;
            if configured_public_key != &generated_public_key {
                anyhow::bail!(
                    "local public key {} does not match generated public key {}",
                    configured_public_key,
                    generated_public_key
                );
            }
        }
    }

    Ok(config)
}

pub(crate) fn validate_derp_settings(
    network_name: &str,
    secret: Option<&str>,
) -> anyhow::Result<()> {
    let trimmed_name = network_name.trim();
    anyhow::ensure!(
        trimmed_name.chars().count() >= 3 && trimmed_name.chars().count() <= 64,
        "DERP network_name must contain 3 to 64 characters"
    );
    let normalized_name = trimmed_name.to_ascii_lowercase();
    anyhow::ensure!(
        !matches!(
            normalized_name.as_str(),
            "default" | "easytier" | "mesh" | "network" | "test" | "vpn"
        ),
        "DERP network_name is too common"
    );
    let secret = secret.context("DERP does not support credential authentication")?;
    anyhow::ensure!(
        !secret.trim().is_empty() && secret.len() >= 16,
        "DERP requires a non-blank network_secret of at least 16 UTF-8 bytes"
    );
    let mut classes = [false; 4];
    for character in secret.chars() {
        let class = if character.is_lowercase() {
            0
        } else if character.is_uppercase() {
            1
        } else if character.is_numeric() {
            2
        } else {
            3
        };
        classes[class] = true;
    }
    anyhow::ensure!(
        classes.into_iter().filter(|present| *present).count() >= 2,
        "DERP network_secret must include at least two of lowercase letters, uppercase letters, digits and other characters"
    );

    Ok(())
}

pub fn validate_derp_config(config: &dyn toml::ConfigLoader) -> anyhow::Result<()> {
    let has_derp_peer = config
        .get_peers()
        .iter()
        .any(|peer| peer.uri.scheme() == "derp");
    if !has_derp_peer {
        return Ok(());
    }

    let identity = config.get_network_identity();
    validate_derp_settings(&identity.network_name, identity.network_secret.as_deref())?;
    let secure_mode = config
        .get_secure_mode()
        .unwrap_or_else(|| common_pb::SecureModeConfig {
            enabled: true,
            ..Default::default()
        });
    anyhow::ensure!(
        secure_mode.enabled,
        "DERP requires secure_mode.enabled = true"
    );
    config.set_secure_mode(Some(normalize_secure_mode_config(secure_mode)?));
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkIdentity {
    pub network_name: String,
    pub network_secret: Option<String>,
    pub network_secret_digest: Option<NetworkSecretDigest>,
}

impl NetworkIdentity {
    pub fn new(network_name: String, network_secret: String) -> Self {
        Self {
            network_secret_digest: Some(network_secret_digest(&network_name, &network_secret)),
            network_name,
            network_secret: Some(network_secret),
        }
    }

    pub fn new_credential(network_name: String) -> Self {
        Self {
            network_name,
            network_secret: None,
            network_secret_digest: None,
        }
    }

    pub fn secret_digest(&self) -> Option<NetworkSecretDigest> {
        if self.network_secret_digest.is_some() {
            self.network_secret_digest
        } else if let Some(network_secret) = &self.network_secret {
            let mut network_secret_digest = [0u8; 32];
            generate_digest_from_str(
                &self.network_name,
                network_secret,
                &mut network_secret_digest,
            );
            Some(network_secret_digest)
        } else {
            None
        }
    }

    pub fn with_secret_digest(mut self) -> Self {
        self.network_secret_digest = self.secret_digest();
        self
    }
}

#[derive(Eq, PartialEq, Hash)]
struct NetworkIdentityWithOnlyDigest {
    network_name: String,
    network_secret_digest: Option<NetworkSecretDigest>,
}

fn generate_digest_from_str(str1: &str, str2: &str, digest: &mut [u8]) {
    let mut hasher = DefaultHasher::new();
    hasher.write(str1.as_bytes());
    hasher.write(str2.as_bytes());

    assert_eq!(digest.len() % 8, 0, "digest length must be multiple of 8");

    let shard_count = digest.len() / 8;
    for i in 0..shard_count {
        digest[i * 8..(i + 1) * 8].copy_from_slice(&hasher.finish().to_be_bytes());
        hasher.write(&digest[..(i + 1) * 8]);
    }
}

fn network_secret_digest(network_name: &str, network_secret: &str) -> NetworkSecretDigest {
    let mut digest = [0u8; 32];
    generate_digest_from_str(network_name, network_secret, &mut digest);
    digest
}

impl From<NetworkIdentity> for NetworkIdentityWithOnlyDigest {
    fn from(identity: NetworkIdentity) -> Self {
        Self {
            network_secret_digest: identity.secret_digest(),
            network_name: identity.network_name,
        }
    }
}

impl PartialEq for NetworkIdentity {
    fn eq(&self, other: &Self) -> bool {
        let self_with_digest = NetworkIdentityWithOnlyDigest::from(self.clone());
        let other_with_digest = NetworkIdentityWithOnlyDigest::from(other.clone());
        self_with_digest == other_with_digest
    }
}

impl Eq for NetworkIdentity {}

impl Hash for NetworkIdentity {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let self_with_digest = NetworkIdentityWithOnlyDigest::from(self.clone());
        self_with_digest.hash(state);
    }
}

impl Default for NetworkIdentity {
    fn default() -> Self {
        Self::new("default".to_string(), "".to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CoreConfig {
    pub node: NodeConfig,
    pub routes: RouteConfig,
    pub peer_policy: PeerPolicyConfig,
    pub traffic: TrafficConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NodeConfig {
    pub peer_id: Option<PeerId>,
    pub instance_id: Option<[u8; 16]>,
    pub hostname: Option<String>,
    pub network_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RouteConfig {
    pub ipv4: Option<IpPrefix>,
    pub ipv6: Option<IpPrefix>,
    pub advertised_routes: Vec<IpPrefix>,
    pub proxy_networks: Vec<ProxyNetworkConfig>,
    pub foreign_networks: Vec<ForeignNetworkConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IpPrefix {
    pub address: IpAddr,
    pub prefix_len: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProxyNetworkConfig {
    pub real: IpPrefix,
    pub mapped: Option<IpPrefix>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForeignNetworkConfig {
    pub name: String,
    pub cidrs: Vec<IpPrefix>,
}

#[optionize::optionized]
#[optionize(object = pb::PeerPolicyConfig)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerPolicyConfig {
    pub p2p_enabled: bool,
    pub relay_peer_rpc: bool,
    pub relay_data: bool,
    pub latency_first: bool,
    pub encryption_required: bool,
}

impl Default for PeerPolicyConfig {
    fn default() -> Self {
        Self {
            p2p_enabled: true,
            relay_peer_rpc: false,
            relay_data: true,
            latency_first: false,
            encryption_required: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct P2pPolicyFlags {
    pub disable_udp_hole_punching: bool,
    pub disable_sym_hole_punching: bool,
    pub disable_upnp: bool,
    pub lazy_p2p: bool,
    pub disable_p2p: bool,
    pub need_p2p: bool,
    pub disguise: P2pDisguiseMode,
    pub prefer_http3_for_p2p: bool,
}

/// No policy set: like an official node, this does not initiate disguise.
impl Default for P2pPolicyFlags {
    fn default() -> Self {
        Self {
            disable_udp_hole_punching: false,
            disable_sym_hole_punching: false,
            disable_upnp: false,
            lazy_p2p: false,
            disable_p2p: false,
            need_p2p: false,
            disguise: P2pDisguiseMode::Off,
            prefer_http3_for_p2p: false,
        }
    }
}

impl P2pPolicyFlags {
    /// `peer` is the policy the peer advertises, or `None` while its route
    /// metadata is unknown; such a peer is dialed like one that advertises
    /// nothing.
    pub(crate) fn transport_policy(&self, peer: Option<P2pDisguiseMode>) -> P2pTransportPolicy {
        let peer_mode = peer.unwrap_or(P2pDisguiseMode::Off);
        let use_disguise = self.disguise.disguises_with(peer_mode);
        P2pTransportPolicy {
            use_disguise,
            allow_raw: self.disguise.allows_raw_with(peer_mode),
            negotiated_disguise: peer.map(|_| use_disguise),
        }
    }
}

/// The shared transport permissions for one automatic P2P attempt.
///
/// Missing route metadata still uses the legacy peer defaults for dialing,
/// but must not overwrite a connection's last negotiated preference. Host
/// capabilities affect selection, never the reported negotiation result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct P2pTransportPolicy {
    use_disguise: bool,
    allow_raw: bool,
    negotiated_disguise: Option<bool>,
}

impl P2pTransportPolicy {
    pub(crate) fn use_disguise(self) -> bool {
        self.use_disguise
    }

    pub(crate) fn allow_raw(self) -> bool {
        self.allow_raw
    }

    pub(crate) fn require_disguise(self) -> bool {
        !self.allow_raw()
    }

    pub(crate) fn negotiated_disguise(self) -> Option<bool> {
        self.negotiated_disguise
    }

    pub(crate) fn is_compatible(self) -> bool {
        self.use_disguise || self.allow_raw
    }

    pub(crate) fn allows_scheme(self, scheme: &str) -> bool {
        if matches!(scheme, "wss" | "http3") {
            self.use_disguise
        } else {
            self.allow_raw
        }
    }

    /// Select the disguised engine when it is requested and available, or
    /// its raw counterpart when permitted. Strict or conflicting policies
    /// never silently fall back when the disguised engine is unavailable.
    pub(crate) fn select_disguised(self, available: bool) -> Option<bool> {
        if self.use_disguise && available {
            Some(true)
        } else if self.allow_raw {
            Some(false)
        } else {
            None
        }
    }
}

pub(crate) fn normalized_p2p_protocol(default_protocol: &str) -> String {
    let protocol = default_protocol.trim().to_ascii_lowercase();
    if protocol.is_empty() {
        DEFAULT_PROTOCOL.to_owned()
    } else {
        protocol
    }
}

/// Disguised transport matching the configured P2P transport preference.
/// This ranks existing HTTP3/WSS paths; it does not upgrade raw UDP/TCP paths.
/// Other transports keep both disguised options at equal priority.
pub(crate) fn preferred_disguised_scheme(default_protocol: &str) -> Option<&'static str> {
    match normalized_p2p_protocol(default_protocol).as_str() {
        "udp" => Some("http3"),
        "tcp" => Some("wss"),
        _ => None,
    }
}

/// Ordering for automatic connection attempts. Existing peer paths use the
/// disguised tier unless disguise is explicitly disabled, independently of
/// whether automatic attempts initiate disguise.
/// A lower rank is preferred; resolution prefixes on tunnel types are ignored.
pub(crate) fn p2p_protocol_rank(default_protocol: &str, use_disguise: bool, scheme: &str) -> u8 {
    let default_protocol = normalized_p2p_protocol(default_protocol);
    let scheme = scheme.rsplit('-').next().unwrap_or(scheme);
    if use_disguise && matches!(scheme, "wss" | "http3") {
        return match preferred_disguised_scheme(&default_protocol) {
            Some(preferred) if scheme != preferred => 1,
            _ => 0,
        };
    }

    let raw_rank = if scheme == default_protocol {
        0
    } else if scheme == "udp" || (scheme == "tcp" && default_protocol == "udp") {
        1
    } else {
        2
    };
    raw_rank + if use_disguise { 2 } else { 0 }
}

#[cfg(test)]
mod preferred_disguised_scheme_tests {
    use super::{p2p_protocol_rank, preferred_disguised_scheme};

    #[test]
    fn p2p_transport_preference_selects_the_disguised_transport() {
        assert_eq!(preferred_disguised_scheme("udp"), Some("http3"));
        assert_eq!(preferred_disguised_scheme("UDP"), Some("http3"));
        assert_eq!(preferred_disguised_scheme(" tcp "), Some("wss"));
        assert_eq!(preferred_disguised_scheme("wg"), None);
        assert_eq!(preferred_disguised_scheme(""), Some("http3"));
        assert_eq!(preferred_disguised_scheme("  "), Some("http3"));
    }

    #[test]
    fn automatic_dial_order_follows_the_negotiated_disguise_preference() {
        for (preferred, use_disguise, order) in [
            ("udp", true, ["http3", "wss", "udp", "tcp"]),
            ("tcp", true, ["wss", "http3", "tcp", "udp"]),
            ("udp", false, ["udp", "tcp", "wss", "http3"]),
            ("tcp", false, ["tcp", "udp", "wss", "http3"]),
            ("", false, ["udp", "tcp", "wss", "http3"]),
            ("  ", true, ["http3", "wss", "udp", "tcp"]),
        ] {
            let ranks = order.map(|scheme| p2p_protocol_rank(preferred, use_disguise, scheme));
            // Disguised preferences must beat both raw transports, rather
            // than merely sorting before them by an incidental tie-breaker.
            assert!(
                ranks[0] < ranks[1],
                "{preferred:?}, disguise={use_disguise}"
            );
            assert!(
                ranks[1] < ranks[2],
                "{preferred:?}, disguise={use_disguise}"
            );
            assert_eq!(
                ranks[2].cmp(&ranks[3]),
                if use_disguise {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Equal
                },
                "{preferred:?}, disguise={use_disguise}"
            );
        }
        assert_eq!(p2p_protocol_rank(" UDP ", true, "http-txt-http3"), 0);
        assert_eq!(p2p_protocol_rank("wg", false, "wg"), 0);
        assert_eq!(p2p_protocol_rank("wg", false, "udp"), 1);
        assert_eq!(p2p_protocol_rank("wg", true, "wss"), 0);
        assert_eq!(p2p_protocol_rank("wg", true, "http3"), 0);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TrafficConfig {
    pub mtu: Option<u16>,
    pub instance_recv_bps_limit: Option<u64>,
    pub foreign_relay_bps_limit: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConfigError {
    #[error("missing required field: {0}")]
    MissingField(&'static str),
    #[error("invalid IPv4 prefix length: {0}")]
    InvalidIpv4Prefix(u8),
    #[error("invalid IPv6 prefix length: {0}")]
    InvalidIpv6Prefix(u8),
    #[error("invalid MTU: {0}")]
    InvalidMtu(u32),
}

impl IpPrefix {
    pub fn new(address: IpAddr, prefix_len: u8) -> Result<Self, ConfigError> {
        match address {
            IpAddr::V4(_) if prefix_len <= 32 => Ok(Self {
                address,
                prefix_len,
            }),
            IpAddr::V4(_) => Err(ConfigError::InvalidIpv4Prefix(prefix_len)),
            IpAddr::V6(_) if prefix_len <= 128 => Ok(Self {
                address,
                prefix_len,
            }),
            IpAddr::V6(_) => Err(ConfigError::InvalidIpv6Prefix(prefix_len)),
        }
    }
}

impl TryFrom<pb::CoreConfig> for CoreConfig {
    type Error = ConfigError;

    fn try_from(value: pb::CoreConfig) -> Result<Self, Self::Error> {
        Ok(Self {
            node: value
                .node
                .map(TryInto::try_into)
                .transpose()?
                .unwrap_or_default(),
            routes: value
                .routes
                .map(TryInto::try_into)
                .transpose()?
                .unwrap_or_default(),
            peer_policy: value.peer_policy.map(Into::into).unwrap_or_default(),
            traffic: value
                .traffic
                .map(TryInto::try_into)
                .transpose()?
                .unwrap_or_default(),
        })
    }
}

impl From<CoreConfig> for pb::CoreConfig {
    fn from(value: CoreConfig) -> Self {
        Self {
            node: Some(value.node.into()),
            routes: Some(value.routes.into()),
            peer_policy: Some(value.peer_policy.into()),
            traffic: Some(value.traffic.into()),
        }
    }
}

impl TryFrom<pb::NodeConfig> for NodeConfig {
    type Error = ConfigError;

    fn try_from(value: pb::NodeConfig) -> Result<Self, Self::Error> {
        Ok(Self {
            peer_id: value.peer_id,
            instance_id: value.instance_id.map(uuid_to_bytes),
            hostname: value.hostname,
            network_name: value.network_name,
        })
    }
}

impl From<NodeConfig> for pb::NodeConfig {
    fn from(value: NodeConfig) -> Self {
        Self {
            peer_id: value.peer_id,
            instance_id: value.instance_id.map(uuid_from_bytes),
            hostname: value.hostname,
            network_name: value.network_name,
        }
    }
}

impl TryFrom<pb::RouteConfig> for RouteConfig {
    type Error = ConfigError;

    fn try_from(value: pb::RouteConfig) -> Result<Self, Self::Error> {
        Ok(Self {
            ipv4: value.ipv4.map(TryInto::try_into).transpose()?,
            ipv6: value.ipv6.map(TryInto::try_into).transpose()?,
            advertised_routes: value.advertised_routes.try_convert()?,
            proxy_networks: value.proxy_networks.try_convert()?,
            foreign_networks: value.foreign_networks.try_convert()?,
        })
    }
}

impl From<RouteConfig> for pb::RouteConfig {
    fn from(value: RouteConfig) -> Self {
        Self {
            ipv4: value.ipv4.map(Into::into),
            ipv6: value.ipv6.map(Into::into),
            advertised_routes: value.advertised_routes.convert(),
            proxy_networks: value.proxy_networks.convert(),
            foreign_networks: value.foreign_networks.convert(),
        }
    }
}

impl TryFrom<pb::IpPrefix> for IpPrefix {
    type Error = ConfigError;

    fn try_from(value: pb::IpPrefix) -> Result<Self, Self::Error> {
        let address = pb_ip_addr_to_std(
            value
                .address
                .ok_or(ConfigError::MissingField("IpPrefix.address"))?,
        )?;
        let prefix_len = u8::try_from(value.prefix_len)
            .map_err(|_| invalid_prefix_for_address(address, value.prefix_len))?;
        Self::new(address, prefix_len)
    }
}

impl<'m> TryFrom<&'m pb::IpPrefix> for IpPrefix {
    type Error = ConfigError;

    fn try_from(value: &'m pb::IpPrefix) -> Result<Self, Self::Error> {
        (*value).try_into()
    }
}

impl From<IpPrefix> for pb::IpPrefix {
    fn from(value: IpPrefix) -> Self {
        Self {
            address: Some(value.address.into()),
            prefix_len: value.prefix_len.into(),
        }
    }
}

impl TryFrom<pb::ProxyNetworkConfig> for ProxyNetworkConfig {
    type Error = ConfigError;

    fn try_from(value: pb::ProxyNetworkConfig) -> Result<Self, Self::Error> {
        Ok(Self {
            real: value
                .real
                .ok_or(ConfigError::MissingField("ProxyNetworkConfig.real"))?
                .try_into()?,
            mapped: value.mapped.map(TryInto::try_into).transpose()?,
        })
    }
}

impl<'m> TryFrom<&'m pb::ProxyNetworkConfig> for ProxyNetworkConfig {
    type Error = ConfigError;

    fn try_from(value: &'m pb::ProxyNetworkConfig) -> Result<Self, Self::Error> {
        (*value).try_into()
    }
}

impl From<ProxyNetworkConfig> for pb::ProxyNetworkConfig {
    fn from(value: ProxyNetworkConfig) -> Self {
        Self {
            real: Some(value.real.into()),
            mapped: value.mapped.map(Into::into),
        }
    }
}

impl TryFrom<pb::ForeignNetworkConfig> for ForeignNetworkConfig {
    type Error = ConfigError;

    fn try_from(value: pb::ForeignNetworkConfig) -> Result<Self, Self::Error> {
        Ok(Self {
            name: value.name,
            cidrs: value.cidrs.try_convert()?,
        })
    }
}

impl<'m> TryFrom<&'m pb::ForeignNetworkConfig> for ForeignNetworkConfig {
    type Error = ConfigError;

    fn try_from(value: &'m pb::ForeignNetworkConfig) -> Result<Self, Self::Error> {
        value.clone().try_into()
    }
}

impl From<ForeignNetworkConfig> for pb::ForeignNetworkConfig {
    fn from(value: ForeignNetworkConfig) -> Self {
        Self {
            name: value.name,
            cidrs: value.cidrs.convert(),
        }
    }
}

impl From<pb::PeerPolicyConfig> for PeerPolicyConfig {
    fn from(value: pb::PeerPolicyConfig) -> Self {
        let mut config = Self::default();
        config.load(value);
        config
    }
}

impl From<PeerPolicyConfig> for pb::PeerPolicyConfig {
    fn from(value: PeerPolicyConfig) -> Self {
        value.downgrade()
    }
}

impl TryFrom<pb::TrafficConfig> for TrafficConfig {
    type Error = ConfigError;

    fn try_from(value: pb::TrafficConfig) -> Result<Self, Self::Error> {
        Ok(Self {
            mtu: value
                .mtu
                .map(|mtu| u16::try_from(mtu).map_err(|_| ConfigError::InvalidMtu(mtu)))
                .transpose()?,
            instance_recv_bps_limit: value.instance_recv_bps_limit,
            foreign_relay_bps_limit: value.foreign_relay_bps_limit,
        })
    }
}

impl From<TrafficConfig> for pb::TrafficConfig {
    fn from(value: TrafficConfig) -> Self {
        Self {
            mtu: value.mtu.map(Into::into),
            instance_recv_bps_limit: value.instance_recv_bps_limit,
            foreign_relay_bps_limit: value.foreign_relay_bps_limit,
        }
    }
}

fn pb_ip_addr_to_std(value: common_pb::IpAddr) -> Result<IpAddr, ConfigError> {
    match value.ip.ok_or(ConfigError::MissingField("IpAddr.ip"))? {
        common_pb::ip_addr::Ip::Ipv4(addr) => Ok(IpAddr::V4(addr.into())),
        common_pb::ip_addr::Ip::Ipv6(addr) => Ok(IpAddr::V6(addr.into())),
    }
}

fn invalid_prefix_for_address(address: IpAddr, prefix_len: u32) -> ConfigError {
    let prefix_len = u8::try_from(prefix_len).unwrap_or(u8::MAX);
    match address {
        IpAddr::V4(_) => ConfigError::InvalidIpv4Prefix(prefix_len),
        IpAddr::V6(_) => ConfigError::InvalidIpv6Prefix(prefix_len),
    }
}

fn uuid_to_bytes(value: common_pb::Uuid) -> [u8; 16] {
    let mut bytes = [0; 16];
    bytes[0..4].copy_from_slice(&value.part1.to_be_bytes());
    bytes[4..8].copy_from_slice(&value.part2.to_be_bytes());
    bytes[8..12].copy_from_slice(&value.part3.to_be_bytes());
    bytes[12..16].copy_from_slice(&value.part4.to_be_bytes());
    bytes
}

fn uuid_from_bytes(bytes: [u8; 16]) -> common_pb::Uuid {
    common_pb::Uuid {
        part1: u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
        part2: u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
        part3: u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
        part4: u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::prelude::BASE64_STANDARD;
    use x25519_dalek::{PublicKey, StaticSecret};

    fn flags(prefer: bool, disable: bool, only: bool) -> P2pPolicyFlags {
        P2pPolicyFlags {
            disguise: peer(prefer, disable, only),
            ..Default::default()
        }
    }

    fn peer(prefer: bool, disable: bool, only: bool) -> P2pDisguiseMode {
        P2pDisguiseMode::from_wire(prefer, disable, only)
    }

    #[test]
    fn disguise_p2p_pairing_requires_both_prefer_or_one_only() {
        let prefer = flags(true, false, false);
        let standard = flags(false, false, false);
        let disable = flags(false, true, false);
        let only = flags(false, false, true);

        assert!(prefer.disguise.disguises_with(peer(true, false, false)));
        assert!(!prefer.disguise.disguises_with(peer(false, false, false)));
        assert!(prefer.disguise.disguises_with(peer(false, false, true)));
        assert!(only.disguise.disguises_with(peer(false, false, false)));
        assert!(!prefer.disguise.disguises_with(peer(false, true, false)));
        assert!(!disable.disguise.disguises_with(peer(false, false, true)));
        assert!(standard.disguise.allows_raw_with(peer(false, false, false)));
        assert!(!only.disguise.allows_raw_with(peer(false, false, false)));
    }

    #[test]
    fn p2p_transport_policy_four_mode_matrix() {
        let modes = [
            (
                "prefer",
                flags(true, false, false),
                peer(true, false, false),
            ),
            ("off", flags(false, false, false), peer(false, false, false)),
            (
                "disabled",
                flags(false, true, false),
                peer(false, true, false),
            ),
            ("only", flags(false, false, true), peer(false, false, true)),
        ];
        // Rows are local modes, columns are remote modes. Each entry is
        // (disguised permitted, raw permitted), including incompatible pairs.
        let expected = [
            [(true, true), (false, true), (false, true), (true, false)],
            [(false, true), (false, true), (false, true), (true, false)],
            [(false, true), (false, true), (false, true), (false, false)],
            [(true, false), (true, false), (false, false), (true, false)],
        ];
        for (local_index, (local_name, local, _)) in modes.iter().enumerate() {
            for (remote_index, (remote_name, _, remote)) in modes.iter().enumerate() {
                let policy = local.transport_policy(Some(*remote));
                let (disguised, raw) = expected[local_index][remote_index];
                let label = format!("{local_name} -> {remote_name}");
                assert_eq!(policy.use_disguise(), disguised, "{label}");
                assert_eq!(policy.allow_raw(), raw, "{label}");
                assert_eq!(policy.require_disguise(), !raw, "{label}");
                assert_eq!(policy.negotiated_disguise(), Some(disguised), "{label}");
                assert_eq!(policy.is_compatible(), disguised || raw, "{label}");
                for scheme in ["wss", "http3"] {
                    assert_eq!(policy.allows_scheme(scheme), disguised, "{label}: {scheme}");
                }
                for scheme in ["tcp", "udp", "ws", "quic"] {
                    assert_eq!(policy.allows_scheme(scheme), raw, "{label}: {scheme}");
                }
                assert_eq!(
                    policy.select_disguised(false),
                    raw.then_some(false),
                    "{label}"
                );
                assert_eq!(
                    policy.select_disguised(true),
                    disguised.then_some(true).or(raw.then_some(false)),
                    "{label}",
                );
            }
        }
    }

    #[test]
    fn p2p_transport_policy_preserves_unknown_peer_metadata() {
        for local in [
            flags(true, false, false),
            flags(false, false, false),
            flags(false, true, false),
            flags(false, false, true),
        ] {
            let unknown = local.transport_policy(None);
            let legacy = local.transport_policy(Some(P2pDisguiseMode::Off));
            assert_eq!(unknown.negotiated_disguise(), None);
            assert_eq!(legacy.negotiated_disguise(), Some(legacy.use_disguise()));
            // Unknown peers keep legacy dialing compatibility without
            // reporting a new negotiated preference to existing connections.
            assert_eq!(unknown.use_disguise(), legacy.use_disguise());
            assert_eq!(unknown.allow_raw(), legacy.allow_raw());
            assert_eq!(
                unknown.select_disguised(true),
                legacy.select_disguised(true)
            );
            assert_eq!(
                unknown.select_disguised(false),
                legacy.select_disguised(false)
            );
        }
        let prefer = flags(true, false, false);
        let rejected = prefer.transport_policy(Some(peer(false, true, false)));
        assert_eq!(rejected.negotiated_disguise(), Some(false));
    }

    #[test]
    fn p2p_transport_policy_capability_fallback_keeps_negotiation() {
        let remote = peer(true, false, false);
        let prefer = flags(true, false, false).transport_policy(Some(remote));
        let only = flags(false, false, true).transport_policy(Some(remote));
        assert_eq!(prefer.select_disguised(false), Some(false));
        assert_eq!(only.select_disguised(false), None);
        assert_eq!(prefer.negotiated_disguise(), Some(true));
        assert_eq!(only.negotiated_disguise(), Some(true));
        assert_eq!(prefer.select_disguised(true), Some(true));
        assert_eq!(only.select_disguised(true), Some(true));
    }

    fn digest(network_name: &str, network_secret: &str) -> NetworkSecretDigest {
        let mut digest = [0u8; 32];
        generate_digest_from_str(network_name, network_secret, &mut digest);
        digest
    }

    #[test]
    fn network_identity_matches_secret_to_digest_identity() {
        let local = NetworkIdentity {
            network_name: "net".to_string(),
            network_secret: Some("secret".to_string()),
            network_secret_digest: None,
        };
        let remote = NetworkIdentity {
            network_name: "net".to_string(),
            network_secret: None,
            network_secret_digest: Some(digest("net", "secret")),
        };

        assert_eq!(local, remote);
    }

    #[test]
    fn network_identity_rejects_different_digest() {
        let local = NetworkIdentity {
            network_name: "net".to_string(),
            network_secret: Some("secret".to_string()),
            network_secret_digest: None,
        };
        let remote = NetworkIdentity {
            network_name: "net".to_string(),
            network_secret: None,
            network_secret_digest: Some(digest("net", "other")),
        };

        assert_ne!(local, remote);
    }

    #[test]
    fn network_identity_equal_values_have_equal_hash() {
        let local = NetworkIdentity {
            network_name: "net".to_string(),
            network_secret: Some("secret".to_string()),
            network_secret_digest: None,
        };
        let remote = NetworkIdentity {
            network_name: "net".to_string(),
            network_secret: None,
            network_secret_digest: Some(digest("net", "secret")),
        };
        let mut local_hasher = DefaultHasher::new();
        let mut remote_hasher = DefaultHasher::new();

        local.hash(&mut local_hasher);
        remote.hash(&mut remote_hasher);

        assert_eq!(local_hasher.finish(), remote_hasher.finish());
    }

    #[test]
    fn network_identity_derives_digest_from_plaintext_secret() {
        let identity = NetworkIdentity {
            network_name: "net".to_string(),
            network_secret: Some("secret".to_string()),
            network_secret_digest: None,
        };

        assert_eq!(identity.secret_digest(), Some(digest("net", "secret")));
    }

    #[test]
    fn network_identity_default_matches_native_default_network() {
        assert_eq!(
            NetworkIdentity::default(),
            NetworkIdentity::new("default".to_string(), "".to_string())
        );
    }

    #[test]
    fn mapped_listener_policy_uses_explicit_host_capabilities() {
        let policy = MappedListenerPolicy::new(["tcp", "ws", "wss"]);
        let parsed = policy
            .parse_urls(&[
                "tcp://127.0.0.1".to_string(),
                "ws://example.com".to_string(),
                "wss://example.com/path".to_string(),
                "ring://peer-id:1000".to_string(),
            ])
            .unwrap();

        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].scheme(), "tcp");
        assert_eq!(parsed[1].scheme(), "ws");
        assert_eq!(parsed[2].scheme(), "wss");
        assert_eq!(parsed[3].port(), Some(1000));

        let error = policy
            .parse_urls(&["ring://peer-id".to_string()])
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("mapped listener port is missing")
        );
    }

    #[test]
    fn derp_validates_identity_and_counts_utf8_bytes() {
        let secret = Some("网络密码长1");
        validate_derp_settings("private-mesh", secret).unwrap();
        validate_derp_settings("private-mesh", Some("éééééééÉ")).unwrap();
        assert!(validate_derp_settings("mesh", secret).is_err());
        assert!(validate_derp_settings("ab", secret).is_err());
        assert!(validate_derp_settings(&"n".repeat(65), secret).is_err());
        assert!(validate_derp_settings(" \t", secret).is_err());
        for invalid in [
            None,
            Some(""),
            Some("                "),
            Some("网络密码12a"),
            Some("abcdefghijklmnop"),
            Some("ABCDEFGHIJKLMNOP"),
            Some("1234567890123456"),
            Some("只有中文的密码"),
        ] {
            assert!(validate_derp_settings("private-mesh", invalid).is_err());
        }
    }

    #[test]
    fn secure_mode_normalization_generates_missing_key_pair() {
        let normalized = normalize_secure_mode_config(common_pb::SecureModeConfig {
            enabled: true,
            local_private_key: None,
            local_public_key: None,
        })
        .unwrap();

        let private_key = normalized.private_key().unwrap();
        let public_key = normalized.public_key().unwrap();
        assert_eq!(public_key, PublicKey::from(&private_key));
    }

    #[test]
    fn secure_mode_normalization_preserves_existing_key_configuration() {
        let private_key = StaticSecret::from([7; 32]);
        let public_key = PublicKey::from(&private_key);
        let config = common_pb::SecureModeConfig {
            enabled: true,
            local_private_key: Some(BASE64_STANDARD.encode(private_key.as_bytes())),
            local_public_key: Some(BASE64_STANDARD.encode(public_key.as_bytes())),
        };

        assert_eq!(
            normalize_secure_mode_config(config.clone()).unwrap(),
            config
        );
    }

    #[test]
    fn secure_mode_normalization_rejects_mismatched_public_key() {
        let private_key = StaticSecret::from([7; 32]);
        let other_public_key = PublicKey::from(&StaticSecret::from([9; 32]));
        let error = normalize_secure_mode_config(common_pb::SecureModeConfig {
            enabled: true,
            local_private_key: Some(BASE64_STANDARD.encode(private_key.as_bytes())),
            local_public_key: Some(BASE64_STANDARD.encode(other_public_key.as_bytes())),
        })
        .unwrap_err()
        .to_string();

        assert!(
            error.contains("does not match generated public key"),
            "{error}"
        );
    }

    #[test]
    fn disabled_secure_mode_does_not_validate_keys() {
        let config = common_pb::SecureModeConfig {
            enabled: false,
            local_private_key: Some("not-base64".to_string()),
            local_public_key: Some("not-base64".to_string()),
        };

        assert_eq!(
            normalize_secure_mode_config(config.clone()).unwrap(),
            config
        );
    }

    #[test]
    fn validates_ip_prefix_lengths() {
        assert!(IpPrefix::new("10.0.0.1".parse().unwrap(), 24).is_ok());
        assert_eq!(
            IpPrefix::new("10.0.0.1".parse().unwrap(), 33),
            Err(ConfigError::InvalidIpv4Prefix(33))
        );
        assert!(IpPrefix::new("2001:db8::1".parse().unwrap(), 64).is_ok());
        assert_eq!(
            IpPrefix::new("2001:db8::1".parse().unwrap(), 129),
            Err(ConfigError::InvalidIpv6Prefix(129))
        );
    }

    #[test]
    fn converts_core_config_from_proto_defaults() {
        let config = CoreConfig::try_from(pb::CoreConfig {
            node: Some(pb::NodeConfig {
                peer_id: Some(7),
                instance_id: None,
                hostname: Some("node-a".to_string()),
                network_name: "net".to_string(),
            }),
            routes: None,
            peer_policy: None,
            traffic: Some(pb::TrafficConfig {
                mtu: Some(1380),
                instance_recv_bps_limit: Some(100),
                foreign_relay_bps_limit: None,
            }),
        })
        .unwrap();

        assert_eq!(config.node.peer_id, Some(7));
        assert_eq!(config.node.hostname.as_deref(), Some("node-a"));
        assert!(config.peer_policy.p2p_enabled);
        assert_eq!(config.traffic.mtu, Some(1380));
    }

    #[test]
    fn converts_ip_prefix_round_trip() {
        let prefix = IpPrefix::new("10.1.0.1".parse().unwrap(), 16).unwrap();
        let pb: pb::IpPrefix = prefix.clone().into();
        assert_eq!(IpPrefix::try_from(pb).unwrap(), prefix);
    }
}

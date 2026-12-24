use std::future::Future;

use crate::config::{P2pPolicyFlags, PeerId};
use crate::proto::common::PeerFeatureFlag;

#[derive(Debug)]
pub struct BackOff {
    backoffs_ms: Vec<u64>,
    current_idx: usize,
}

impl BackOff {
    pub fn new(backoffs_ms: Vec<u64>) -> Self {
        Self {
            backoffs_ms,
            current_idx: 0,
        }
    }

    pub fn next_backoff(&mut self) -> u64 {
        let backoff = self.backoffs_ms[self.current_idx];
        self.current_idx = (self.current_idx + 1).min(self.backoffs_ms.len() - 1);
        backoff
    }

    pub fn rollback(&mut self) {
        self.current_idx = self.current_idx.saturating_sub(1);
    }

    pub async fn sleep_for_next_backoff(&mut self) {
        let backoff = self.next_backoff();
        if backoff > 0 {
            crate::foundation::time::sleep(crate::foundation::time::Duration::from_millis(backoff))
                .await;
        }
    }
}

pub fn should_try_p2p_with_peer(
    feature_flag: Option<&PeerFeatureFlag>,
    allow_public_server: bool,
    local_disable_p2p: bool,
    local_need_p2p: bool,
) -> bool {
    feature_flag
        .map(|flag| {
            flag.overlay_owner_peer_id.is_none()
                && (allow_public_server || !flag.is_public_server)
                && (!local_disable_p2p || flag.need_p2p)
                && (!flag.disable_p2p || local_need_p2p)
        })
        .unwrap_or(!local_disable_p2p)
}

pub fn should_background_p2p_with_peer(
    feature_flag: Option<&PeerFeatureFlag>,
    allow_public_server: bool,
    lazy_p2p: bool,
    local_disable_p2p: bool,
    local_need_p2p: bool,
) -> bool {
    should_try_p2p_with_peer(
        feature_flag,
        allow_public_server,
        local_disable_p2p,
        local_need_p2p,
    ) && (!lazy_p2p || feature_flag.map(|flag| flag.need_p2p).unwrap_or(false))
}

/// Whether an inbound hole-punch request is accepted under the local P2P
/// policy. A node that disabled P2P only serves callers advertising
/// `need_p2p`; callers it cannot identify or look up are rejected, mirroring
/// the initiator-side `unwrap_or(!local_disable_p2p)` strictness from the
/// disabled node's point of view. `caller_feature_flag` is only awaited when
/// the answer depends on it.
pub async fn accept_inbound_punch<F>(
    local_disable_p2p: bool,
    caller_peer_id: Option<u64>,
    caller_feature_flag: impl FnOnce(PeerId) -> F,
) -> bool
where
    F: Future<Output = Option<PeerFeatureFlag>>,
{
    if !local_disable_p2p {
        return true;
    }
    let Some(caller_peer_id) = caller_peer_id.and_then(|peer_id| PeerId::try_from(peer_id).ok())
    else {
        return false;
    };
    caller_feature_flag(caller_peer_id)
        .await
        .is_some_and(|flag| flag.need_p2p)
}

/// Shared per-peer admission gate for the automatic P2P engines (direct
/// connector, TCP and UDP hole punching). A peer qualifies when background
/// P2P is allowed unconditionally, or when on-demand P2P is allowed and the
/// peer either has recent traffic or still lacks an acceptable direct
/// connection (`already_connected` = a connection satisfying the engine's
/// transport policy exists).
pub fn p2p_engine_gate(
    feature_flag: Option<&PeerFeatureFlag>,
    allow_public_server: bool,
    policy: &P2pPolicyFlags,
    has_recent_traffic: bool,
    has_direct_connection: bool,
    already_connected: bool,
) -> bool {
    let static_allowed = should_background_p2p_with_peer(
        feature_flag,
        allow_public_server,
        policy.lazy_p2p,
        policy.disable_p2p,
        policy.need_p2p,
    );
    let dynamic_allowed = should_try_p2p_with_peer(
        feature_flag,
        allow_public_server,
        policy.disable_p2p,
        policy.need_p2p,
    );
    static_allowed
        || (dynamic_allowed
            && (has_recent_traffic || (has_direct_connection && !already_connected)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_saturates_and_can_rollback() {
        let mut backoff = BackOff::new(vec![10, 20]);

        assert_eq!(backoff.next_backoff(), 10);
        assert_eq!(backoff.next_backoff(), 20);
        assert_eq!(backoff.next_backoff(), 20);
        backoff.rollback();
        assert_eq!(backoff.next_backoff(), 10);
    }

    #[test]
    fn overlay_peers_never_trigger_p2p() {
        let overlay = PeerFeatureFlag {
            overlay_owner_peer_id: Some(1),
            need_p2p: true,
            ..Default::default()
        };
        assert!(!should_try_p2p_with_peer(Some(&overlay), true, false, true));
    }

    #[test]
    fn lazy_background_p2p_requires_need_p2p() {
        let no_need_p2p = PeerFeatureFlag {
            need_p2p: false,
            ..Default::default()
        };
        let need_p2p = PeerFeatureFlag {
            need_p2p: true,
            ..Default::default()
        };

        assert!(should_background_p2p_with_peer(
            Some(&no_need_p2p),
            false,
            false,
            false,
            false
        ));
        assert!(!should_background_p2p_with_peer(
            Some(&no_need_p2p),
            false,
            true,
            false,
            false
        ));
        assert!(should_background_p2p_with_peer(
            Some(&need_p2p),
            false,
            true,
            false,
            false
        ));
    }

    #[test]
    fn p2p_policy_respects_public_server_setting() {
        let public_server = PeerFeatureFlag {
            is_public_server: true,
            ..Default::default()
        };

        assert!(!should_try_p2p_with_peer(
            Some(&public_server),
            false,
            false,
            false
        ));
        assert!(should_try_p2p_with_peer(
            Some(&public_server),
            true,
            false,
            false
        ));
        assert!(!should_background_p2p_with_peer(
            Some(&public_server),
            false,
            false,
            false,
            false
        ));
        assert!(should_background_p2p_with_peer(
            Some(&public_server),
            true,
            false,
            false,
            false
        ));
    }

    #[test]
    fn disable_p2p_only_allows_need_p2p_exceptions() {
        let normal_peer = PeerFeatureFlag::default();
        let need_peer = PeerFeatureFlag {
            need_p2p: true,
            ..Default::default()
        };
        let disable_peer = PeerFeatureFlag {
            disable_p2p: true,
            ..Default::default()
        };
        let disable_need_peer = PeerFeatureFlag {
            disable_p2p: true,
            need_p2p: true,
            ..Default::default()
        };

        assert!(should_try_p2p_with_peer(
            Some(&normal_peer),
            false,
            false,
            false
        ));
        assert!(should_try_p2p_with_peer(None, false, false, false));
        assert!(!should_try_p2p_with_peer(None, false, true, false));
        assert!(!should_try_p2p_with_peer(
            Some(&normal_peer),
            false,
            true,
            false
        ));
        assert!(should_try_p2p_with_peer(
            Some(&need_peer),
            false,
            true,
            false
        ));
        assert!(!should_try_p2p_with_peer(
            Some(&disable_peer),
            false,
            false,
            false
        ));
        assert!(should_try_p2p_with_peer(
            Some(&disable_peer),
            false,
            false,
            true
        ));
        assert!(should_try_p2p_with_peer(
            Some(&disable_need_peer),
            false,
            true,
            true
        ));
        assert!(!should_try_p2p_with_peer(
            Some(&disable_need_peer),
            false,
            true,
            false
        ));
    }

    #[tokio::test]
    async fn inbound_punch_respects_local_disable_with_need_p2p_exception() {
        let flag = |need_p2p| {
            move |_| async move {
                Some(PeerFeatureFlag {
                    need_p2p,
                    ..Default::default()
                })
            }
        };
        let unknown = |_| async { None };
        // When P2P is enabled locally every inbound punch is accepted.
        assert!(accept_inbound_punch(false, Some(7), flag(false)).await);
        assert!(accept_inbound_punch(false, None, unknown).await);

        // A disabled node rejects normal peers and unknown callers, but
        // still serves peers that explicitly declare need_p2p.
        assert!(!accept_inbound_punch(true, Some(7), flag(false)).await);
        assert!(!accept_inbound_punch(true, Some(7), unknown).await);
        assert!(!accept_inbound_punch(true, None, flag(true)).await);
        assert!(!accept_inbound_punch(true, Some(u64::MAX), flag(true)).await);
        assert!(accept_inbound_punch(true, Some(7), flag(true)).await);
    }

    #[test]
    fn engine_gate_admits_background_or_on_demand_peers() {
        let mut policy = P2pPolicyFlags::default();
        // Without lazy P2P the background allowance admits unconditionally,
        // even when a policy-satisfying connection already exists (the
        // caller decides what to do with that combination).
        assert!(p2p_engine_gate(None, false, &policy, false, false, true));

        // lazy_p2p removes the background allowance...
        policy.lazy_p2p = true;
        assert!(!p2p_engine_gate(None, false, &policy, false, false, true));
        // ...but on-demand P2P still admits recent traffic, and a peer with
        // a direct connection only while the policy is not satisfied yet.
        assert!(p2p_engine_gate(None, false, &policy, true, false, true));
        assert!(p2p_engine_gate(None, false, &policy, false, true, false));
        assert!(!p2p_engine_gate(None, false, &policy, false, true, true));
    }
}

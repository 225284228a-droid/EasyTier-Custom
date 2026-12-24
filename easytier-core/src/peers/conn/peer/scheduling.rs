//! Scheduling for a peer's connections: plans which member sends a packet,
//! selects the preferred connection, and reconciles redundant ones.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use arc_swap::ArcSwapOption;
use crossbeam_utils::atomic::AtomicCell;
use parking_lot::Mutex;
use tokio::sync::mpsc;

use super::super::{
    cleanup_policy::CleanupPolicyPair,
    parallel,
    peer_conn::{PeerConn, PeerConnId},
};
use super::{ArcPeerConn, ConnMap, Peer};
use crate::{
    config::{PeerId, p2p_protocol_rank},
    packet::ZCPacket,
    peers::error::Error,
    proto::common::Flags,
};

pub(super) struct ParallelSendState {
    pub(super) epoch: uuid::Uuid,
    pub(super) sequence: u64,
    /// When each member is expected to have transmitted what was queued on it.
    pub(super) busy_until: HashMap<PeerConnId, Instant>,
    pub(super) sent_bytes: HashMap<PeerConnId, u64>,
    pub(super) pool_anchor: Option<(uuid::Uuid, uuid::Uuid)>,
    /// When `pool_anchor` last changed; starts its selection window.
    pub(super) anchor_since: Option<Instant>,
    /// Each flow's latest sequence; packets without a flow share one chain.
    pub(super) flows: HashMap<Option<crate::packet::FlowHash>, (u64, Instant)>,
}

/// How long after an anchor is chosen a clearly faster manual path may still
/// replace it. Other manual paths stay open until then, so their latency can
/// be compared.
pub(super) const ANCHOR_SELECTION_WINDOW: Duration = if cfg!(test) {
    Duration::from_millis(300)
} else {
    Duration::from_secs(5)
};

/// A manual path replaces the anchor within its selection window only when it
/// is faster by at least a tenth of the anchor's latency and by 2 ms.
const ANCHOR_GAIN_DIVISOR: u64 = 10;
const ANCHOR_MIN_GAIN_US: u64 = 2_000;

/// The anchor a peer's connections are built around: the pool ID member
/// tokens carry and, for manual paths, the manual connection that is kept and
/// expanded. The smaller peer ID chooses it and the other end follows; both
/// echo their anchor in parallel control messages.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct AnchorView {
    pub(super) key: Option<(uuid::Uuid, uuid::Uuid)>,
    /// The remote's latest control message carries `key` too.
    pub(super) agreed: bool,
    /// Both ends use `key` and its selection window has passed, so other
    /// manual paths may be retired.
    pub(super) settled: bool,
}

impl AnchorView {
    pub(super) fn of(policy: &parallel::ParallelPolicy, state: &Mutex<ParallelSendState>) -> Self {
        let remote = policy.remote_anchor();
        let (key, since) = {
            let state = state.lock();
            (state.pool_anchor, state.anchor_since)
        };
        let Some(key) = key else {
            return Self::default();
        };
        let agreed = remote == Some(key);
        Self {
            key: Some(key),
            agreed,
            settled: agreed && since.is_some_and(|t| t.elapsed() >= ANCHOR_SELECTION_WINDOW),
        }
    }

    /// The bootstrap connection that names the anchor.
    pub(super) fn is_anchor(&self, conn: &PeerConn) -> bool {
        self.key.is_some()
            && conn.parallel_member().is_none()
            && conn.cleanup_policy().shared_connection_key() == self.key
    }

    /// The anchor or a member dialed into its pool.
    pub(super) fn in_pool(&self, conn: &PeerConn) -> bool {
        self.is_anchor(conn)
            || conn
                .parallel_member()
                .is_some_and(|member| Some((member.pool_id, member.epoch)) == self.key)
    }
}

fn clearly_faster(candidate_us: u64, current_us: u64) -> bool {
    let gain = (current_us / ANCHOR_GAIN_DIVISOR).max(ANCHOR_MIN_GAIN_US);
    candidate_us.saturating_add(gain) <= current_us
}

/// A flow quiet for this long starts a new chain: its earlier packets have
/// long been handed on or given up.
const FLOW_IDLE: Duration = Duration::from_secs(2);
const MAX_FLOWS: usize = 4096;
impl ParallelSendState {
    /// The distance back to the flow's previous packet, zero for a new chain.
    pub(super) fn chain(
        &mut self,
        flow: Option<crate::packet::FlowHash>,
        sequence: u64,
        now: Instant,
    ) -> u32 {
        if self.flows.len() >= MAX_FLOWS && !self.flows.contains_key(&flow) {
            self.flows
                .retain(|_, (_, last)| now.saturating_duration_since(*last) < FLOW_IDLE);
            if self.flows.len() >= MAX_FLOWS {
                // Too many live flows: the oldest restart their chains.
                let mut ages: Vec<_> = self.flows.values().map(|(_, last)| *last).collect();
                ages.sort();
                let cutoff = ages[ages.len() / 2];
                self.flows.retain(|_, (_, last)| *last > cutoff);
            }
        }
        let previous = self.flows.insert(flow, (sequence, now));
        previous
            .filter(|(_, last)| now.saturating_duration_since(*last) < FLOW_IDLE)
            .and_then(|(prev, _)| u32::try_from(sequence.checked_sub(prev)?).ok())
            .unwrap_or(0)
    }
}
impl Default for ParallelSendState {
    fn default() -> Self {
        Self {
            epoch: uuid::Uuid::new_v4(),
            sequence: 0,
            busy_until: HashMap::new(),
            sent_bytes: HashMap::new(),
            pool_anchor: None,
            anchor_since: None,
            flows: HashMap::new(),
        }
    }
}

/// How fast a member transmits and how far away the peer is over it.
#[derive(Clone, Copy)]
pub(super) struct LaneModel {
    pub(super) bps: u64,
    pub(super) one_way: Duration,
}

impl LaneModel {
    pub(super) fn transmit_time(self, bytes: usize) -> Duration {
        Duration::from_micros((bytes as u64).saturating_mul(8_000_000) / self.bps.max(1))
    }

    /// When a packet queued now would arrive at the peer. The member's queue
    /// is modelled from its estimated rate: backlog in the kernel or the
    /// network is not observable, and datagram paths never queue locally.
    pub(super) fn arrival(
        self,
        busy_until: Option<Instant>,
        now: Instant,
        bytes: usize,
    ) -> Instant {
        busy_until.map_or(now, |busy| busy.max(now)) + self.transmit_time(bytes) + self.one_way
    }
}

/// One member with its delivery model, refreshed with the send plan.
pub(super) struct Lane {
    pub(super) conn: ArcPeerConn,
    /// Absent while any member's rate is unknown.
    pub(super) model: Option<LaneModel>,
    pub(super) order_key: Option<(uuid::Uuid, uuid::Uuid)>,
}

/// What `send_msg` needs for every packet. Computing it walks every
/// connection and copies connection info, so it is cached and recomputed only
/// after the generation changes: on connection admission and removal, and on
/// the maintenance tick, which picks up latency verification and renegotiated
/// parallel targets.
pub(super) struct SendPlan {
    pub(super) generation: u64,
    pub(super) target: u32,
    pub(super) members: Vec<Lane>,
    /// Stripe packets across `members` instead of using the default connection.
    pub(super) stripe: bool,
    pub(super) my_peer_id: PeerId,
}

/// Invalidation also drops the cached plan: it holds its members, and a removed
/// connection must be released so its tunnel closes. The generation rejects a
/// plan that a concurrent sender computed before the change.
#[derive(Default)]
pub(super) struct SendPlanCache {
    pub(super) plan: ArcSwapOption<SendPlan>,
    pub(super) generation: AtomicU64,
}

impl SendPlanCache {
    pub(super) fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        self.plan.store(None);
    }
}

pub(super) fn compute_send_plan(
    conns: &ConnMap,
    flags: &Flags,
    generation: u64,
    parallel_send: &Mutex<ParallelSendState>,
    receiver: &parallel::ParallelReceiver,
    anchor: &AnchorView,
) -> SendPlan {
    let (target, members) = parallel_members(conns, flags, anchor);
    let first_info = members.first().map(|conn| conn.get_conn_info());
    let capable = first_info.as_ref().is_some_and(|info| {
        parallel::remote_offer(&info.features).is_some()
            && parallel::tx_epoch(&info.features).is_some()
    });
    let mut state = parallel_send.lock();
    // Once striping has started it continues on a single member, so the
    // receiver keeps one ordered sequence.
    let stripe = capable && !members.is_empty() && (target > 1 || state.sequence > 0);
    if stripe {
        let member = |id: &PeerConnId| members.iter().any(|c| c.get_conn_id() == *id);
        state.busy_until.retain(|id, _| member(id));
        state.sent_bytes.retain(|id, _| member(id));
        let baseline = state.sent_bytes.values().copied().min().unwrap_or(0);
        for conn in &members {
            state
                .sent_bytes
                .entry(conn.get_conn_id())
                .or_insert(baseline);
        }
    }
    drop(state);
    let stats: Vec<_> = members.iter().map(|conn| conn.get_stats()).collect();
    if stripe {
        receiver.set_max_rtt_us(
            stats
                .iter()
                .map(|stats| stats.latency_us)
                .max()
                .unwrap_or(0),
        );
    }
    // Only rates measured from delivery are trusted for scheduling; a window
    // estimate may promise more than a shaped path delivers.
    let delivered: Vec<_> = members.iter().map(|conn| conn.delivered_tx_bps()).collect();
    let rates_known = delivered.iter().all(|bps| *bps > 0);
    let members = members
        .into_iter()
        .zip(stats.into_iter().zip(delivered))
        .map(|(conn, (stats, bps))| Lane {
            order_key: conn.cleanup_policy().shared_connection_key(),
            model: rates_known.then(|| LaneModel {
                bps,
                one_way: Duration::from_micros(stats.latency_us / 2),
            }),
            conn,
        })
        .collect();
    SendPlan {
        generation,
        target,
        members,
        stripe,
        my_peer_id: first_info.map_or(0, |info| info.my_peer_id),
    }
}

pub(super) fn parallel_members(
    conns: &ConnMap,
    flags: &Flags,
    anchor: &AnchorView,
) -> (u32, Vec<ArcPeerConn>) {
    let Some(preferred) = select_preferred_conn(conns, flags, anchor) else {
        return (1, Vec::new());
    };
    let target = preferred.parallel_target();
    let preferred_info = preferred.get_conn_info();
    let Some(tunnel) = preferred_info.tunnel.as_ref() else {
        return (1, Vec::new());
    };
    let protocol = tunnel
        .tunnel_type
        .rsplit('-')
        .next()
        .unwrap_or(&tunnel.tunnel_type);
    let mut members: Vec<_> = conns
        .iter()
        .filter_map(|entry| {
            let conn = entry.value();
            if conn.is_closed()
                || conn.get_stats().latency_us == 0
                || conn.parallel_target() != target
            {
                return None;
            }
            let info = conn.get_conn_info();
            let info_tunnel = info.tunnel?;
            if info_tunnel.tunnel_type.rsplit('-').next() != Some(protocol) {
                return None;
            }
            // A manual pool holds every manual path of its protocol and the
            // members dialed into it. Both ends see the same connections, so
            // no address is compared.
            if preferred.is_manual()
                && conn.get_conn_id() != preferred.get_conn_id()
                && !(conn.is_manual()
                    && (anchor.in_pool(conn)
                        || (conn.parallel_member().is_none()
                            && preferred.parallel_allowed()
                            && conn.parallel_allowed())))
            {
                return None;
            }
            Some(conn.clone())
        })
        .collect();
    members.sort_by_key(|c| c.cleanup_policy().shared_connection_key());
    if preferred.is_manual() {
        return manual_pool(&preferred, target, members);
    }
    if target > 1 {
        let mut slots = std::collections::BTreeSet::new();
        members.retain(|c| slots.insert(c.parallel_member().map_or(0, |m| m.slot)));
    }
    members.truncate(target as usize);
    (target, members)
}

/// Every manual path stays in the pool, up to the connection limit, and
/// members dialed into the anchor's pool fill it up to the negotiated target.
/// With two paths the pool stripes even when the negotiated target is one.
/// `candidates` are sorted by shared connection key.
fn manual_pool(
    preferred: &ArcPeerConn,
    target: u32,
    candidates: Vec<ArcPeerConn>,
) -> (u32, Vec<ArcPeerConn>) {
    let lead = preferred.get_conn_id();
    let (mut paths, mut slots): (Vec<_>, Vec<_>) = candidates
        .into_iter()
        .partition(|conn| conn.parallel_member().is_none());
    // The selected connection always stays and leads: it is the anchor, or a
    // member of its pool once the anchor's own connection is gone. Stable
    // sorts keep the shared key order otherwise, so both ends agree.
    paths.sort_by_key(|conn| conn.get_conn_id() != lead);
    paths.truncate((preferred.parallel_connection_limit() as usize).max(1));
    let size = (target as usize).max(paths.len());
    // The lowest slots are kept; one connection per slot.
    slots.sort_by_key(|conn| {
        (
            conn.get_conn_id() != lead,
            conn.parallel_member().map_or(0, |m| m.slot),
        )
    });
    let mut taken = std::collections::BTreeSet::new();
    slots.retain(|conn| taken.insert(conn.parallel_member().map_or(0, |m| m.slot)));
    slots.truncate(size - paths.len());
    let mut members = paths;
    members.extend(slots);
    members.sort_by_key(|conn| conn.get_conn_id() != lead);
    (size as u32, members)
}

/// The end with the smaller peer ID chooses the anchor; the other follows the
/// anchor in its control messages. A verified manual path wins over
/// automatic bootstraps. Among manual paths the fastest is chosen, a clearly
/// faster one replaces it only within the selection window, and it is kept
/// while a verified manual connection still carries it. Returns whether the
/// anchor changed.
pub(super) async fn reconcile_parallel_anchor(
    conns: &ConnMap,
    state: &Mutex<ParallelSendState>,
    policy: &parallel::ParallelPolicy,
    peer_id: PeerId,
    close: &mpsc::Sender<PeerConnCloseEvent>,
) -> bool {
    let live: Vec<ArcPeerConn> = conns
        .iter()
        .filter(|conn| !conn.value().is_closed())
        .map(|conn| conn.value().clone())
        .collect();
    let bootstraps: Vec<_> = live
        .iter()
        .filter(|conn| {
            conn.parallel_member().is_none()
                && parallel::remote_offer(&conn.get_conn_info().features).is_some()
        })
        .collect();
    let keys: Vec<_> = bootstraps
        .iter()
        .filter_map(|conn| conn.cleanup_policy().shared_connection_key())
        .collect();
    let my_peer = conns
        .iter()
        .next()
        .map(|conn| conn.value().get_conn_info().my_peer_id);
    let follower = my_peer.is_some_and(|my| peer_id < my);
    let remote_authority = if follower {
        policy.remote_anchor()
    } else {
        None
    };
    let verified_manual = |conn: &ArcPeerConn| {
        let latency = conn.get_stats().latency_us;
        (conn.is_manual() && latency > 0).then_some(latency)
    };
    // (latency, key) of every verified manual path; only the deciding end
    // compares latency.
    let manual: Vec<_> = if follower {
        Vec::new()
    } else {
        bootstraps
            .iter()
            .filter_map(|conn| {
                Some((
                    verified_manual(conn)?,
                    conn.cleanup_policy().shared_connection_key()?,
                ))
            })
            .collect()
    };
    let (current, since) = {
        let state = state.lock();
        (state.pool_anchor, state.anchor_since)
    };
    // The lowest latency of the verified manual connections that carry the
    // current anchor: its bootstrap or members dialed into its pool.
    let current_manual = current.and_then(|key| {
        let view = AnchorView {
            key: Some(key),
            ..Default::default()
        };
        live.iter()
            .filter(|conn| view.in_pool(conn))
            .filter_map(verified_manual)
            .min()
    });
    let desired = if let Some(remote) = remote_authority {
        remote
    } else if let Some(&(best_latency, best)) = manual.iter().min() {
        let in_window = since.is_some_and(|t| t.elapsed() < ANCHOR_SELECTION_WINDOW);
        match (current, current_manual) {
            (Some(current), Some(latency))
                if !(in_window && clearly_faster(best_latency, latency)) =>
            {
                current
            }
            _ => best,
        }
    } else if let (Some(current), Some(_)) = (current, current_manual) {
        current
    } else {
        let Some(candidate) = keys.iter().min().copied() else {
            return false;
        };
        current
            .filter(|old| keys.contains(old))
            .map_or(candidate, |old| old.min(candidate))
    };
    let anchor = {
        let mut state = state.lock();
        // Admission may have set the first anchor meanwhile; decide again on
        // the next round.
        if state.pool_anchor != current || current == Some(desired) {
            return false;
        };
        state.pool_anchor = Some(desired);
        state.anchor_since = Some(Instant::now());
        desired
    };
    let obsolete: Vec<_> = conns
        .iter()
        .filter(|conn| {
            conn.value()
                .parallel_member()
                .is_some_and(|member| (member.pool_id, member.epoch) != anchor)
        })
        .map(|conn| *conn.key())
        .collect();
    for id in obsolete {
        let _ = close.send(PeerConnCloseEvent::Closed(id)).await;
    }
    true
}

#[derive(Debug, Clone)]
pub(super) enum PeerConnCloseEvent {
    Closed(PeerConnId),
    Redundant {
        conn_id: PeerConnId,
        replacement_id: PeerConnId,
        use_disguise: bool,
        policy: CleanupPolicyPair,
    },
}

/// Revalidate a queued cleanup against the live replacement and the immutable
/// ordering both endpoints advertised. Manual paths yield to the agreed
/// anchor; automatic paths must be strictly worse under both protocol
/// preferences.
fn redundant_conn_eligible(
    conn: &PeerConn,
    replacement: &PeerConn,
    flags: &Flags,
    proposed_use_disguise: bool,
    negotiated: Option<bool>,
    proposed_policy: &CleanupPolicyPair,
    anchor: &AnchorView,
) -> bool {
    if !flags.close_redundant_conns_when_disguised
        || conn.get_conn_id() == replacement.get_conn_id()
        || replacement.is_closed()
        || replacement.get_stats().latency_us == 0
        || !conn.cleanup_policy().same_ordering_as(proposed_policy)
        || replacement.cleanup_policy() != proposed_policy
        || !proposed_policy.matches_current_flags(flags)
    {
        return false;
    }
    if replacement.is_manual() {
        // The two ends measure different RTTs, so only the anchor the
        // deciding end chose may retire another manual path, once both ends
        // use it and its latency comparison has settled. This also prevents
        // crossed cleanup when only one endpoint has enabled cleanup.
        return !conn.is_manual()
            || (anchor.settled && anchor.in_pool(replacement) && !anchor.in_pool(conn));
    }
    if !conn.can_retire_as_redundant()
        || negotiated != Some(proposed_use_disguise)
        || use_disguise_preference(flags, negotiated) != proposed_use_disguise
        || proposed_policy.agreed_disguise(flags) != Some(proposed_use_disguise)
    {
        return false;
    }
    let (Some(candidate), Some(replacement)) = (
        conn.get_conn_info().tunnel,
        replacement.get_conn_info().tunnel,
    ) else {
        return false;
    };
    proposed_policy.both_prefer_transport(&replacement.tunnel_type, &candidate.tunnel_type)
}

impl PeerConnCloseEvent {
    pub(super) fn removable_id(
        &self,
        conns: &ConnMap,
        flags: &Flags,
        negotiated: Option<bool>,
        anchor: &AnchorView,
    ) -> Option<PeerConnId> {
        match self {
            Self::Closed(id) => Some(*id),
            Self::Redundant {
                conn_id,
                replacement_id,
                use_disguise,
                policy,
            } => {
                let replacement = conns.get(replacement_id)?.value().clone();
                let conn = conns.get(conn_id)?.value().clone();
                redundant_conn_eligible(
                    &conn,
                    &replacement,
                    flags,
                    *use_disguise,
                    negotiated,
                    policy,
                    anchor,
                )
                .then_some(*conn_id)
            }
        }
    }
}

pub(super) fn conn_latency_sort_key(latency_us: u64, is_hole_punched: bool) -> (bool, u64) {
    (is_hole_punched && latency_us == 0, latency_us)
}

pub(super) fn preferred_conn_sort_key(
    latency_us: u64,
    is_hole_punched: bool,
    protocol_rank: u8,
) -> (bool, u8, u64) {
    let (unverified, latency) = conn_latency_sort_key(latency_us, is_hole_punched);
    (unverified, protocol_rank, latency)
}

fn use_disguise_preference(flags: &Flags, negotiated: Option<bool>) -> bool {
    let mode = flags.p2p_disguise();
    !mode.forbids() && negotiated.unwrap_or(mode.initiates())
}

pub(super) fn conn_protocol_rank(conn: &PeerConn, flags: &Flags) -> Option<u8> {
    if conn.is_manual() {
        return Some(0);
    }
    if conn.is_attached() {
        return None;
    }
    let tunnel = conn.get_conn_info().tunnel?;
    if tunnel.tunnel_type.rsplit('-').next() == Some("ring") {
        // Ring tunnels are control/test transports, but a direct connector
        // harness legitimately uses one to stand in for an encrypted peer
        // tunnel. Treat that direct connection as a plain preferred path.
        return (conn.origin() == crate::peers::PeerConnectionOrigin::Direct).then_some(1);
    }
    // The dialing policy controls whether to initiate disguise, not whether
    // an already established WSS/HTTP3 path can replace raw TCP/UDP.
    if conn.parallel_target() > 1 {
        let info = conn.get_conn_info();
        if let Some(rank) = conn.cleanup_policy().parallel_transport_rank(
            &tunnel.tunnel_type,
            info.my_peer_id,
            info.peer_id,
        ) {
            return Some(1 + rank);
        }
    }
    Some(
        1 + p2p_protocol_rank(
            &flags.default_protocol,
            !flags.p2p_disguise().forbids(),
            &tunnel.tunnel_type,
        ),
    )
}

/// Manual paths rank the agreed anchor first, then the members of its pool,
/// then by the connection identity both ends share; RTT would let the two
/// ends pick different paths.
pub(super) fn select_preferred_conn(
    conns: &ConnMap,
    flags: &Flags,
    anchor: &AnchorView,
) -> Option<ArcPeerConn> {
    conns
        .iter()
        .filter(|conn| !conn.value().is_closed())
        .min_by_key(|conn| {
            let conn = conn.value();
            let (unverified, rank, latency) = preferred_conn_sort_key(
                conn.get_stats().latency_us,
                conn.is_hole_punched() || conn.is_manual() || conn.parallel_target() > 1,
                conn_protocol_rank(conn, flags).unwrap_or(1),
            );
            let manual_key = conn.is_manual().then(|| {
                (
                    !anchor.in_pool(conn),
                    !anchor.is_anchor(conn),
                    conn.cleanup_policy().shared_connection_key(),
                )
            });
            let protocol = if conn.parallel_target() > 1 && !conn.is_manual() {
                conn.get_conn_info()
                    .tunnel
                    .map(|t| {
                        t.tunnel_type
                            .rsplit('-')
                            .next()
                            .unwrap_or(&t.tunnel_type)
                            .to_owned()
                    })
                    .unwrap_or_default()
            } else {
                String::new()
            };
            (unverified, rank, protocol, manual_key, latency)
        })
        .map(|conn| conn.value().clone())
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn reconcile_peer_connections(
    conns: &ConnMap,
    flags: &Flags,
    negotiated_disguise: &AtomicCell<Option<bool>>,
    default_conn: &ArcSwapOption<PeerConn>,
    update_lock: &Mutex<()>,
    close_event_sender: &mpsc::Sender<PeerConnCloseEvent>,
    peer_id: PeerId,
    anchor: &AnchorView,
) {
    let (replacement, use_disguise) = {
        let _update_guard = update_lock.lock();
        let use_disguise = use_disguise_preference(flags, negotiated_disguise.load());
        let selected = select_preferred_conn(conns, flags, anchor);
        default_conn.store(selected.clone());
        (selected, use_disguise)
    };
    // Another manual path stays until the anchor has settled: the deciding
    // end may still switch to it, and the other end must not retire the path
    // it is about to choose.
    let retirable = |conn: &PeerConn| !conn.is_manual() || anchor.in_pool(conn) || anchor.settled;
    // A negotiated pool retains its members. Retire the previous protocol only
    // once the selected pool has passed ping on every required member.
    let (target, members) = parallel_members(conns, flags, anchor);
    if target > 1 {
        if members.len() < target as usize {
            return;
        }
        if members
            .first()
            .is_some_and(|conn| !conn.parallel_can_trim())
        {
            return;
        }
        let member_ids: Vec<_> = members.iter().map(|c| c.get_conn_id()).collect();
        let stale: Vec<_> = conns
            .iter()
            .filter(|c| {
                !member_ids.contains(c.key())
                    && c.value().get_stats().latency_us > 0
                    && (c.value().can_retire_as_redundant() || c.value().parallel_allowed())
                    && retirable(c.value())
            })
            .map(|c| *c.key())
            .collect();
        for id in stale {
            let _ = close_event_sender
                .send(PeerConnCloseEvent::Closed(id))
                .await;
        }
        return;
    }
    if conns
        .iter()
        .any(|conn| conn.value().parallel_member().is_some())
        && members.first().is_some_and(|conn| conn.parallel_can_trim())
    {
        let keep = members[0].get_conn_id();
        let stale: Vec<_> = conns
            .iter()
            .filter(|conn| {
                *conn.key() != keep && !conn.value().is_attached() && retirable(conn.value())
            })
            .map(|conn| *conn.key())
            .collect();
        for conn in stale {
            let _ = close_event_sender
                .send(PeerConnCloseEvent::Closed(conn))
                .await;
        }
        return;
    }
    if !flags.close_redundant_conns_when_disguised {
        return;
    }
    let Some(replacement) = replacement else {
        return;
    };
    // A fresh replacement connection is usable for pruning only after a
    // successful round trip: a zero latency means the first ping has not
    // answered yet, and the replacement may still be half-open. Keep the
    // fallback while the first ping is pending - for punched and direct
    // (non-punched) paths alike.
    if replacement.get_stats().latency_us == 0 {
        return;
    }
    let policy = replacement.cleanup_policy().clone();
    if !policy.matches_current_flags(flags)
        || (!replacement.is_manual()
            && (negotiated_disguise.load().is_none()
                || policy.agreed_disguise(flags) != Some(use_disguise)))
    {
        return;
    }
    let negotiated = negotiated_disguise.load();
    let redundant = conns
        .iter()
        .filter(|entry| {
            !entry.value().is_closed()
                && redundant_conn_eligible(
                    entry.value(),
                    &replacement,
                    flags,
                    use_disguise,
                    negotiated,
                    &policy,
                    anchor,
                )
        })
        .map(|entry| entry.key().to_owned())
        .collect::<Vec<_>>();

    for conn_id in redundant {
        if replacement.is_closed()
            || !conns.contains_key(&replacement.get_conn_id())
            || (!replacement.is_manual()
                && use_disguise != use_disguise_preference(flags, negotiated_disguise.load()))
        {
            break;
        }
        tracing::info!(
            ?conn_id,
            %peer_id,
            replacement_conn_id = %replacement.get_conn_id(),
            "a preferred connection is ready, closing a redundant connection"
        );
        if let Err(error) = close_event_sender
            .send(PeerConnCloseEvent::Redundant {
                conn_id,
                replacement_id: replacement.get_conn_id(),
                use_disguise,
                policy: policy.clone(),
            })
            .await
        {
            tracing::warn!(?conn_id, %error, "failed to close redundant connection");
        }
    }
}

impl Peer {
    pub(super) fn anchor_view(&self) -> AnchorView {
        AnchorView::of(&self.parallel_policy, &self.parallel_send)
    }

    pub(super) fn send_plan(&self) -> Arc<SendPlan> {
        let generation = self.send_plan.generation.load(Ordering::Acquire);
        if let Some(plan) = self.send_plan.plan.load().as_ref()
            && plan.generation == generation
        {
            return plan.clone();
        }
        let plan = Arc::new(compute_send_plan(
            &self.conns,
            &self.context.flags(),
            generation,
            &self.parallel_send,
            &self.parallel_receiver,
            &self.anchor_view(),
        ));
        self.send_plan.plan.store(Some(plan.clone()));
        // An invalidation raced with this computation: do not keep its
        // members alive in the cache.
        if self.send_plan.generation.load(Ordering::Acquire) != generation {
            self.send_plan.plan.store(None);
        }
        plan
    }

    /// Sends on the member expected to deliver the packet first, from its
    /// modelled queue, rate and one-way delay. Until every member's rate is
    /// known, members take turns by bytes sent, which also gives each one the
    /// traffic its rate is measured from. A member that cannot take the
    /// packet now yields to the next.
    pub(super) async fn send_striped(&self, msg: ZCPacket, plan: &SendPlan) -> Result<(), Error> {
        let send = self.send_striped_inner(msg, plan);
        tokio::pin!(send);
        if !parallel::diag_enabled() {
            return (&mut send).await;
        }
        tokio::select! {
            result = &mut send => result,
            _ = tokio::time::sleep(Duration::from_secs(1)) => {
                tracing::warn!(
                    peer = %self.peer_node_id,
                    "striped send blocked over a second waiting for a member queue"
                );
                (&mut send).await
            }
        }
    }

    async fn send_striped_inner(&self, msg: ZCPacket, plan: &SendPlan) -> Result<(), Error> {
        for lane in &plan.members {
            lane.conn.disable_queue_expiry();
        }
        let bytes = msg.buf_len() + crate::packet::PARALLEL_PACKET_OVERHEAD;
        let now = Instant::now();
        let record_sent = |state: &mut ParallelSendState, lane: &Lane| {
            let id = lane.conn.get_conn_id();
            *state.sent_bytes.entry(id).or_default() += bytes as u64;
            if let Some(model) = lane.model {
                let busy = state.busy_until.entry(id).or_insert(now);
                *busy = (*busy).max(Instant::now()) + model.transmit_time(bytes);
            }
        };
        // Assigning the sequence and queueing it under one lock keeps each
        // member's queue in sequence order, which lets the receiver treat a
        // gap behind an ordered member as loss.
        let stamp = |state: &mut ParallelSendState, msg: ZCPacket| {
            let sequence = state.sequence;
            state.sequence = state.sequence.wrapping_add(1);
            let prev = state.chain(msg.flow_hash, sequence, now);
            parallel::wrap(
                msg,
                plan.my_peer_id,
                self.peer_node_id,
                state.epoch,
                sequence,
                prev,
            )
        };
        let (order, msg) = {
            let mut state = self.parallel_send.lock();
            let mut order: Vec<_> = plan
                .members
                .iter()
                .map(|lane| {
                    let id = lane.conn.get_conn_id();
                    let arrival = lane.model.map_or(now, |model| {
                        model.arrival(state.busy_until.get(&id).copied(), now, bytes)
                    });
                    let sent = state.sent_bytes.get(&id).copied().unwrap_or(0);
                    ((arrival, sent, lane.order_key), lane)
                })
                .collect();
            order.sort_by_key(|(key, _)| *key);
            for &(_, lane) in &order {
                if let Some(permit) = lane.conn.try_reserve_send() {
                    permit.send(stamp(&mut state, msg));
                    record_sent(&mut state, lane);
                    return Ok(());
                }
            }
            (order, msg)
        };
        // Backpressure waits for any member to become writable; a stalled
        // first member cannot block the other paths. The packet is numbered
        // only once it has a slot: numbered while waiting, it could reach a
        // member after later packets and look lost to the receiver.
        use futures::StreamExt;
        let mut ready = futures::stream::FuturesUnordered::new();
        for (_, lane) in order {
            ready.push(async move {
                let permit = lane.conn.reserve_send().await;
                (lane, permit)
            });
        }
        while let Some((lane, permit)) = ready.next().await {
            if let Ok(permit) = permit {
                let mut state = self.parallel_send.lock();
                permit.send(stamp(&mut state, msg));
                record_sent(&mut state, lane);
                return Ok(());
            }
        }
        // Every member is closed: recompute for the next packet.
        self.send_plan.invalidate();
        Err(Error::PeerNoConnectionError(self.peer_node_id))
    }

    pub(crate) fn parallel_connection_status(
        &self,
    ) -> crate::proto::common::ParallelConnectionStatus {
        let anchor = self.anchor_view();
        let (target, members) = parallel_members(&self.conns, &self.context.flags(), &anchor);
        let selected = select_preferred_conn(&self.conns, &self.context.flags(), &anchor);
        crate::proto::common::ParallelConnectionStatus {
            target,
            active_conn_ids: members
                .iter()
                .map(|c| c.get_conn_id().to_string())
                .collect(),
            protocol: selected
                .as_ref()
                .and_then(|c| c.get_conn_info().tunnel)
                .map(|t| t.tunnel_type)
                .unwrap_or_default(),
            fallback_reason: if selected
                .as_ref()
                .is_some_and(|c| parallel::remote_offer(&c.get_conn_info().features).is_none())
            {
                "peer does not support parallel connections".into()
            } else if self.context.disable_parallel_connections() {
                "parallel connections disabled".into()
            } else if self
                .parallel_policy
                .remote()
                .is_some_and(|remote| remote.disabled)
            {
                "parallel connections disabled by remote peer".into()
            } else if selected
                .as_ref()
                .is_some_and(|conn| conn.parallel_connection_limit() == 1 && !conn.is_manual())
            {
                "connection quota retains the available path during protocol migration".into()
            } else if members.len() < target as usize {
                "waiting for healthy connections".into()
            } else {
                String::new()
            },
        }
    }

    pub(crate) fn reserve_parallel_slot(&self) -> Option<parallel::ParallelDialReservation> {
        self.reserve_parallel_slot_for_protocol(None)
    }

    pub(crate) fn reserve_parallel_slot_for_protocol(
        &self,
        requested: Option<&str>,
    ) -> Option<parallel::ParallelDialReservation> {
        let anchor = self.anchor_view();
        // The remote admits members of the pool it agreed on only; a manual
        // path expands once the deciding end has made it the anchor.
        let (pool_id, epoch) = anchor.key.filter(|_| anchor.agreed)?;
        let (target, members) = parallel_members(&self.conns, &self.context.flags(), &anchor);
        if target <= 1 {
            return None;
        }
        let selected = select_preferred_conn(&self.conns, &self.context.flags(), &anchor)?;
        if selected.is_manual() && !anchor.in_pool(&selected) {
            return None;
        }
        // Slots number the members dialed into the pool, up to the
        // negotiated target; extra manual paths only enlarge the pool.
        let slot_range = selected.parallel_target();
        let info = selected.get_conn_info();
        let tunnel = info.tunnel.as_ref()?;
        let current = tunnel.tunnel_type.rsplit('-').next()?;
        let protocol = requested.unwrap_or(current);
        let upgrading = protocol != current
            && !selected.is_manual()
            && selected.cleanup_policy().parallel_transport_rank(
                protocol,
                info.my_peer_id,
                info.peer_id,
            ) < selected.cleanup_policy().parallel_transport_rank(
                current,
                info.my_peer_id,
                info.peer_id,
            );
        let cap = selected.parallel_connection_limit() as usize;
        let live: Vec<_> = self
            .conns
            .iter()
            .filter(|conn| !conn.value().is_closed())
            .map(|conn| conn.value().clone())
            .collect();
        if live.len() >= cap && (upgrading || protocol == current) {
            let healthy = live
                .iter()
                .filter(|conn| conn.get_stats().latency_us > 0)
                .count();
            let victim = live
                .iter()
                .filter(|conn| {
                    conn.get_stats().latency_us > 0
                        && conn
                            .get_conn_info()
                            .tunnel
                            .is_some_and(|t| t.tunnel_type.rsplit('-').next() != Some(protocol))
                })
                .max_by_key(|conn| conn.parallel_member().map_or(0, |member| member.slot));
            let pending = self.parallel_reservations.len();
            if healthy > 1
                && pending == 0
                && let Some(victim) = victim
            {
                let _ = self
                    .close_event_sender
                    .try_send(PeerConnCloseEvent::Closed(victim.get_conn_id()));
                return None;
            }
            if upgrading || victim.is_some() {
                return None;
            }
        }
        if (!upgrading && members.len() >= target as usize)
            || (requested.is_some() && protocol != current && !upgrading)
        {
            return None;
        }
        let occupied = self
            .conns
            .iter()
            .filter(|c| {
                !c.value().is_closed()
                    && c.value()
                        .get_conn_info()
                        .tunnel
                        .is_some_and(|t| t.tunnel_type.rsplit('-').next() == Some(protocol))
            })
            .map(|c| c.value().parallel_member().map_or(0, |m| m.slot))
            .collect();
        self.parallel_reservations
            .reserve(pool_id, epoch, slot_range, &occupied)
    }

    pub(crate) fn parallel_manual_url(&self) -> Option<url::Url> {
        let selected =
            select_preferred_conn(&self.conns, &self.context.flags(), &self.anchor_view())?;
        let info = selected.get_conn_info();
        if !selected.is_manual() || !info.is_client {
            return None;
        }
        info.tunnel?.remote_addr.map(Into::into)
    }

    pub(crate) fn parallel_default_protocol(&self) -> Option<String> {
        let selected =
            select_preferred_conn(&self.conns, &self.context.flags(), &self.anchor_view())?;
        if selected.parallel_target() <= 1 || selected.is_manual() {
            return None;
        }
        let info = selected.get_conn_info();
        selected
            .cleanup_policy()
            .parallel_default_protocol(info.my_peer_id, info.peer_id)
    }

    /// Records route metadata for revalidating automatic cleanup against the
    /// handshake policy. This does not change established transport rankings.
    pub(crate) fn note_negotiated_disguise(&self, use_disguise: bool) {
        let _update_guard = self.default_conn_update_lock.lock();
        if self.negotiated_disguise.swap(Some(use_disguise)) != Some(use_disguise) {
            self.default_conn.store(None);
        }
    }

    pub(crate) fn has_connection_at_least_as_preferred(&self, target_scheme: &str) -> bool {
        let flags = self.context.flags();
        let anchor = self.anchor_view();
        // Ring tunnels are control/test transports (the direct scheduling
        // harness uses one as its mock encrypted tunnel). An alive ring path
        // already connects the peers; do not keep dialing fallbacks around it.
        if self.conns.iter().any(|entry| {
            let conn = entry.value();
            !conn.is_closed()
                && !conn.is_attached()
                && conn
                    .get_conn_info()
                    .tunnel
                    .as_ref()
                    .is_none_or(|t| t.tunnel_type.rsplit('-').next() == Some("ring"))
        }) {
            return true;
        }
        let (target, members) = parallel_members(&self.conns, &flags, &anchor);
        if target > 1 {
            if let Some(selected) = select_preferred_conn(&self.conns, &flags, &anchor) {
                if selected.is_manual() {
                    return selected.get_stats().latency_us > 0;
                }
                let info = selected.get_conn_info();
                let rank = selected.cleanup_policy().parallel_transport_rank(
                    target_scheme,
                    info.my_peer_id,
                    info.peer_id,
                );
                let current_rank = info.tunnel.as_ref().and_then(|t| {
                    selected.cleanup_policy().parallel_transport_rank(
                        &t.tunnel_type,
                        info.my_peer_id,
                        info.peer_id,
                    )
                });
                return members.len() >= target as usize && current_rank <= rank;
            }
            return false;
        }
        let target_rank = 1 + p2p_protocol_rank(
            &flags.default_protocol,
            !flags.p2p_disguise().forbids(),
            target_scheme,
        );
        self.conns.iter().any(|entry| {
            let conn = entry.value();
            let ring_tunnel = conn
                .get_conn_info()
                .tunnel
                .as_ref()
                .is_some_and(|t| t.tunnel_type.rsplit('-').next() == Some("ring"));
            !conn.is_closed()
                && (conn.parallel_target() == 1 || conn.get_stats().latency_us > 0)
                && (!conn.is_manual() || conn.get_stats().latency_us > 0 || ring_tunnel)
                && conn_protocol_rank(conn, &flags).is_some_and(|rank| rank <= target_rank)
        })
    }
}

#[cfg(test)]
mod chain_tests {
    use super::*;
    use crate::packet::{FlowHash, FlowKey};

    fn flow(port: u16) -> Option<FlowHash> {
        Some(
            FlowKey {
                src: std::net::SocketAddr::from(([10, 0, 0, 1], port)),
                dst: std::net::SocketAddr::from(([10, 0, 0, 2], 80)),
                protocol: 6,
            }
            .into(),
        )
    }

    #[test]
    fn each_flow_points_back_to_its_own_previous_packet() {
        let mut state = ParallelSendState::default();
        let now = Instant::now();
        assert_eq!(state.chain(flow(1), 0, now), 0);
        assert_eq!(state.chain(flow(2), 1, now), 0);
        assert_eq!(state.chain(None, 2, now), 0);
        assert_eq!(state.chain(flow(1), 3, now), 3);
        assert_eq!(state.chain(flow(2), 4, now), 3);
        assert_eq!(state.chain(None, 5, now), 3);
        assert_eq!(state.chain(flow(1), 6, now), 3);
        // A quiet flow restarts its chain; so does one too far back to name.
        assert_eq!(state.chain(flow(2), 7, now + FLOW_IDLE), 0);
        assert_eq!(state.chain(flow(1), 7 + u64::from(u32::MAX), now), 0);
    }

    #[test]
    fn the_flow_table_stays_bounded() {
        let mut state = ParallelSendState::default();
        let now = Instant::now();
        for port in 0..MAX_FLOWS as u16 * 2 {
            state.chain(
                flow(port),
                u64::from(port),
                now + Duration::from_micros(u64::from(port)),
            );
        }
        assert!(state.flows.len() <= MAX_FLOWS);
        // The newest flows keep their chains.
        let last = MAX_FLOWS as u64 * 2 - 1;
        assert_eq!(
            state.chain(flow(last as u16), last + 1, now + FLOW_IDLE / 2),
            1
        );
    }
}

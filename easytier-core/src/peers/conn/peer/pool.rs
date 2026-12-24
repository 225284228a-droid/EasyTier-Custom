//! Parallel v3 pool topology.
//!
//! One deterministic plan from a connection snapshot. Manual paths are
//! structural: an anchor and every manual path of its protocol stay in the
//! plan while their handshake is live, even before their first latency sample,
//! so expansion counts the paths that are already present and never turns the
//! anchor bootstrap into an ordinary pool member. The selected connection for
//! data still prefers verified latency; `lead` is the anchor path for URL
//! expansion and slot reservations.

use std::collections::BTreeSet;

use super::scheduling::{AnchorView, select_preferred_conn};
use super::{ArcPeerConn, ConnMap};
use crate::proto::common::Flags;

pub(super) struct PoolPlan {
    pub(super) target: u32,
    /// Anchor path for a manual pool, or the selected connection for an
    /// automatic pool. `parallel_manual_url` and slot reservations use this.
    pub(super) lead: Option<ArcPeerConn>,
    /// Ordered send/status members. For a manual pool this includes every live
    /// structural path and kept pool member, including unmeasured ones.
    pub(super) members: Vec<ArcPeerConn>,
}

pub(super) fn plan_pool(conns: &ConnMap, flags: &Flags, anchor: &AnchorView) -> PoolPlan {
    let Some(selected) = select_preferred_conn(conns, flags, anchor) else {
        return PoolPlan {
            target: 1,
            lead: None,
            members: Vec::new(),
        };
    };
    let anchor_path = conns
        .iter()
        .map(|entry| entry.value().clone())
        .find(|conn| !conn.is_closed() && conn.is_manual() && anchor.is_anchor(conn));
    if let Some(lead) = anchor_path {
        return manual_pool(conns, anchor, &lead);
    }
    if selected.is_manual() {
        return manual_pool(conns, anchor, &selected);
    }
    auto_pool(conns, &selected)
}

fn auto_pool(conns: &ConnMap, selected: &ArcPeerConn) -> PoolPlan {
    let target = selected.parallel_target();
    let Some(lead_info) = selected.get_conn_info().tunnel else {
        return PoolPlan {
            target,
            lead: Some(selected.clone()),
            members: Vec::new(),
        };
    };
    let protocol = lead_info
        .tunnel_type
        .rsplit('-')
        .next()
        .unwrap_or(&lead_info.tunnel_type)
        .to_owned();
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
            let tunnel = conn.get_conn_info().tunnel?;
            if tunnel.tunnel_type.rsplit('-').next() != Some(protocol.as_str()) {
                return None;
            }
            Some(conn.clone())
        })
        .collect();
    members.sort_by_key(|conn| conn.cleanup_policy().shared_connection_key());
    if target > 1 {
        let mut slots = BTreeSet::new();
        members.retain(|conn| slots.insert(conn.parallel_member().map_or(0, |member| member.slot)));
    }
    members.truncate(target as usize);
    PoolPlan {
        target,
        lead: Some(selected.clone()),
        members,
    }
}

fn manual_pool(conns: &ConnMap, anchor: &AnchorView, lead: &ArcPeerConn) -> PoolPlan {
    let target = lead.parallel_target();
    let Some(lead_info) = lead.get_conn_info().tunnel else {
        return PoolPlan {
            target,
            lead: Some(lead.clone()),
            members: Vec::new(),
        };
    };
    let protocol = lead_info
        .tunnel_type
        .rsplit('-')
        .next()
        .unwrap_or(&lead_info.tunnel_type)
        .to_owned();
    let lead_id = lead.get_conn_id();
    let limit = lead.parallel_connection_limit().max(1) as usize;
    let lead_allowed = lead.parallel_allowed();
    let mut paths = Vec::new();
    let mut slots = Vec::new();
    for entry in conns.iter() {
        let conn = entry.value();
        // A manual pool only admits manual paths and members dialed into it.
        if conn.is_closed() || !conn.is_manual() || conn.parallel_target() != target {
            continue;
        }
        let Some(tunnel) = conn.get_conn_info().tunnel else {
            continue;
        };
        if tunnel.tunnel_type.rsplit('-').next() != Some(protocol.as_str()) {
            continue;
        }
        let id = conn.get_conn_id();
        if conn.parallel_member().is_some() {
            if id == lead_id || anchor.in_pool(conn) {
                slots.push(conn.clone());
            }
        } else if id == lead_id || anchor.in_pool(conn) || (lead_allowed && conn.parallel_allowed())
        {
            // Paths stay structural from handshake until close, even while
            // their latency is still unmeasured. `latency_us == 0` must not
            // hide the anchor or shift the target onto more members.
            paths.push(conn.clone());
        }
    }
    if !paths
        .iter()
        .chain(slots.iter())
        .any(|conn| conn.get_conn_id() == lead_id)
    {
        if lead.parallel_member().is_some() {
            slots.push(lead.clone());
        } else {
            paths.push(lead.clone());
        }
    }
    paths.sort_by_key(|conn| {
        (
            conn.get_conn_id() != lead_id,
            conn.cleanup_policy().shared_connection_key(),
        )
    });
    paths.truncate(limit);
    let size = (target as usize).max(paths.len());
    slots.sort_by_key(|conn| {
        (
            conn.get_conn_id() != lead_id,
            conn.parallel_member().map_or(0, |member| member.slot),
        )
    });
    let mut seen = BTreeSet::new();
    slots.retain(|conn| seen.insert(conn.parallel_member().map_or(0, |member| member.slot)));
    slots.truncate(size.saturating_sub(paths.len()));
    let mut members = paths;
    members.extend(slots);
    members.sort_by_key(|conn| conn.get_conn_id() != lead_id);
    PoolPlan {
        target: size as u32,
        lead: Some(lead.clone()),
        members,
    }
}

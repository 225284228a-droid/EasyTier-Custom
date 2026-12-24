use super::super::{parallel::ParallelMemberToken, peer_session::PeerSessionStore};
use super::*;
use crate::peers::test_support::bounded_tunnel::bounded_tunnel_pair;
use crate::{
    packet::PacketType,
    peers::{
        PacketRecvChanReceiver, PeerConnectionOrigin,
        context::{NetworkIdentity, PeerContext},
        create_packet_recv_chan,
    },
    proto::common::TunnelInfo,
    tunnel::{
        SplitTunnel, Tunnel,
        ring::{RingTunnel, create_ring_socket_pair},
    },
};
use futures::StreamExt;
use std::collections::HashMap;
use std::time::{Duration, Instant};

struct ParallelContext {
    count: std::sync::atomic::AtomicU32,
    disabled: std::sync::atomic::AtomicBool,
    limit: u32,
    prefer_disguise: bool,
}
impl ParallelContext {
    fn new(count: u32) -> Self {
        Self {
            count: std::sync::atomic::AtomicU32::new(count),
            disabled: std::sync::atomic::AtomicBool::new(false),
            limit: 16,
            prefer_disguise: false,
        }
    }
}
impl PeerContext for ParallelContext {
    fn network_identity(&self) -> NetworkIdentity {
        NetworkIdentity::default()
    }
    fn parallel_connections(&self) -> u32 {
        self.count.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn disable_parallel_connections(&self) -> bool {
        self.disabled.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn flags(&self) -> Flags {
        Flags {
            default_protocol: "tcp".into(),
            p2p_disguise_mode: if self.prefer_disguise {
                "prefer"
            } else {
                "off"
            }
            .into(),
            ..Default::default()
        }
    }
    fn parallel_connection_limit(&self) -> u32 {
        self.limit
    }
}

/// Deterministic per-connection cap: the receiver consumes one data packet per
/// interval. Control/ping traffic remains independent of the data window.
#[derive(Debug)]
struct CappedTunnel {
    inner: RingTunnel,
    interval: Duration,
}
impl Tunnel for CappedTunnel {
    fn split(&self) -> SplitTunnel {
        let (stream, sink) = self.inner.split();
        let interval = self.interval;
        let stream = stream.then(move |packet| async move {
            if packet.as_ref().is_ok_and(|p| p.peer_manager_header().is_some_and(|h| matches!(h.packet_type, t if t == PacketType::Data as u8 || t == PacketType::ParallelData as u8 || t == PacketType::ParallelLossyData as u8))) {
                tokio::time::sleep(interval).await;
            }
            packet
        });
        (Box::pin(stream), sink)
    }
    fn info(&self) -> Option<TunnelInfo> {
        self.inner.info()
    }
}

async fn add_connection(
    a: &Peer,
    b: &Peer,
    context: ArcPeerContext,
    remote_context: ArcPeerContext,
    token: Option<ParallelMemberToken>,
    cap: Duration,
) -> (PeerConnId, PeerConnId) {
    add_connection_sized(a, b, context, remote_context, token, cap, 64).await
}

/// A ring drops what does not fit, as a UDP socket would; a ring that never
/// fills stands in for a stream transport, which waits instead.
async fn add_connection_sized(
    a: &Peer,
    b: &Peer,
    context: ArcPeerContext,
    remote_context: ArcPeerContext,
    token: Option<ParallelMemberToken>,
    cap: Duration,
    ring: usize,
) -> (PeerConnId, PeerConnId) {
    let work = async {
        let (first, second) = create_ring_socket_pair(ring);
        let info = Some(TunnelInfo {
            tunnel_type: "tcp".into(),
            ..Default::default()
        });
        let mut local = PeerConn::new_with_peer_id_hint_and_origin(
            1,
            context,
            Box::new(CappedTunnel {
                inner: RingTunnel::new(first, info.clone()),
                interval: cap,
            }),
            Some(2),
            Arc::new(PeerSessionStore::new()),
            PeerConnectionOrigin::Direct,
        );
        let mut remote = PeerConn::new_with_peer_id_hint_and_origin(
            2,
            remote_context,
            Box::new(CappedTunnel {
                inner: RingTunnel::new(second, info),
                interval: cap,
            }),
            Some(1),
            Arc::new(PeerSessionStore::new()),
            PeerConnectionOrigin::Listener,
        );
        let (left, right) = tokio::join!(
            local.do_handshake_as_client(),
            remote.do_handshake_as_server_ext(|_, _| Ok(()))
        );
        left.unwrap();
        right.unwrap();
        let ids = (local.get_conn_id(), remote.get_conn_id());
        a.add_peer_conn(local).await.unwrap();
        b.add_peer_conn(remote).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if a.conns.get(&ids.0).unwrap().get_stats().latency_us > 0
                    && b.conns.get(&ids.1).unwrap().get_stats().latency_us > 0
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        ids
    };
    super::super::parallel::scope_optional(token, work).await
}

/// Reserves the next slot once both ends have agreed on the pool anchor,
/// which takes a maintenance round or two after the first connection.
async fn reserve_slot(peer: &Peer) -> super::super::parallel::ParallelDialReservation {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(reservation) = peer.reserve_parallel_slot() {
                return reservation;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("pool needs another slot")
}

async fn make_pool(count: u32, cap: Duration) -> (Arc<Peer>, Arc<Peer>, PacketRecvChanReceiver) {
    let context: ArcPeerContext = Arc::new(ParallelContext::new(count));
    let (left_tx, _left_rx) = create_packet_recv_chan();
    let (right_tx, right_rx) = create_packet_recv_chan();
    let left = Arc::new(Peer::new(2, left_tx, context.clone()));
    let right = Arc::new(Peer::new(1, right_tx, context.clone()));
    for slot in 0..count {
        let reservation = if slot == 0 {
            None
        } else {
            Some(reserve_slot(&left).await)
        };
        add_connection(
            &left,
            &right,
            context.clone(),
            context.clone(),
            reservation.as_ref().map(|r| r.token()),
            cap,
        )
        .await;
    }
    assert_eq!(
        left.parallel_connection_status().active_conn_ids.len(),
        count as usize
    );
    assert_eq!(
        right.parallel_connection_status().active_conn_ids.len(),
        count as usize
    );
    (left, right, right_rx)
}

async fn transfer_flow(
    peer: &Peer,
    receiver: &mut PacketRecvChanReceiver,
    packets: u32,
) -> Duration {
    transfer_flow_between(peer, receiver, packets, 1, 2).await
}

async fn transfer_flow_between(
    peer: &Peer,
    receiver: &mut PacketRecvChanReceiver,
    packets: u32,
    from: PeerId,
    to: PeerId,
) -> Duration {
    let before = Instant::now();
    let send = async {
        for seq in 0..packets {
            let mut payload = [0u8; 128];
            payload[..4].copy_from_slice(&seq.to_be_bytes());
            let mut packet = ZCPacket::new_with_payload(&payload);
            packet.fill_peer_manager_hdr(from, to, PacketType::Data as u8);
            peer.send_msg(packet).await.unwrap();
        }
    };
    let recv = async {
        for seq in 0..packets {
            let packet = receiver.recv().await.unwrap();
            assert_eq!(
                &packet.payload()[..4],
                &seq.to_be_bytes(),
                "one flow must retain packet order across connections"
            );
        }
    };
    tokio::time::timeout(Duration::from_secs(15), async {
        tokio::join!(send, recv);
    })
    .await
    .unwrap();
    before.elapsed()
}

#[tokio::test]
async fn single_flow_uses_every_member_and_scales_with_per_connection_cap() {
    let cap = Duration::from_millis(7);
    let (single, _remote, mut single_rx) = make_pool(1, cap).await;
    let single_duration = transfer_flow(&single, &mut single_rx, 192).await;
    let (pool, _remote_pool, mut pool_rx) = make_pool(4, cap).await;
    let before: HashMap<_, _> = pool
        .conns
        .iter()
        .map(|c| (*c.key(), c.value().get_stats().tx_bytes))
        .collect();
    let pool_duration = transfer_flow(&pool, &mut pool_rx, 192).await;
    eprintln!(
        "single_flow_per_connection_cap: single={single_duration:?}, pool={pool_duration:?}, ratio={:.3}",
        single_duration.as_secs_f64() / pool_duration.as_secs_f64()
    );
    for c in pool.conns.iter() {
        assert!(
            c.value().get_stats().tx_bytes > before[c.key()],
            "each independent connection must send data"
        );
    }
    assert!(
        single_duration.as_secs_f64() / pool_duration.as_secs_f64() >= 2.5,
        "single={single_duration:?}, pool={pool_duration:?}"
    );
}

#[tokio::test]
async fn remaining_members_keep_sequence_and_replacement_reuses_vacant_slot() {
    let (left, right, mut receiver) = make_pool(4, Duration::from_millis(1)).await;
    transfer_flow(&left, &mut receiver, 8).await;
    let removed = left
        .conns
        .iter()
        .find(|c| c.value().parallel_member().is_some_and(|m| m.slot == 2))
        .unwrap()
        .get_conn_id();
    left.close_peer_conn(&removed).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while left.conns.contains_key(&removed) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    transfer_flow(&left, &mut receiver, 8).await;
    let reservation = reserve_slot(&left).await;
    assert_eq!(reservation.token().slot, 2);
    let context: ArcPeerContext = Arc::new(ParallelContext::new(4));
    add_connection(
        &left,
        &right,
        context.clone(),
        context,
        Some(reservation.token()),
        Duration::from_millis(1),
    )
    .await;
    transfer_flow(&left, &mut receiver, 8).await;
    assert_eq!(left.parallel_connection_status().active_conn_ids.len(), 4);
}

#[tokio::test]
async fn runtime_disable_acknowledges_drains_and_can_reenable() {
    let left_context = Arc::new(ParallelContext::new(4));
    let right_context = Arc::new(ParallelContext::new(4));
    let (left_tx, _left_rx) = create_packet_recv_chan();
    let (right_tx, mut receiver) = create_packet_recv_chan();
    let left = Peer::new(2, left_tx, left_context.clone());
    let right = Peer::new(1, right_tx, right_context.clone());
    for slot in 0..4 {
        let reservation = if slot == 0 {
            None
        } else {
            Some(reserve_slot(&left).await)
        };
        add_connection(
            &left,
            &right,
            left_context.clone(),
            right_context.clone(),
            reservation.as_ref().map(|r| r.token()),
            Duration::from_millis(1),
        )
        .await;
    }
    transfer_flow(&left, &mut receiver, 16).await;
    left_context
        .disabled
        .store(true, std::sync::atomic::Ordering::Relaxed);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if left.parallel_connection_status().target == 1
                && right.parallel_connection_status().target == 1
                && left.conns.len() == 1
                && right.conns.len() == 1
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both peers should acknowledge the disabled offer and retire extras");
    transfer_flow(&left, &mut receiver, 16).await;
    left_context
        .disabled
        .store(false, std::sync::atomic::Ordering::Relaxed);
    tokio::time::timeout(Duration::from_secs(5), async {
        while right.parallel_connection_status().target != 4 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    for _ in 0..3 {
        let reservation = reserve_slot(&left).await;
        add_connection(
            &left,
            &right,
            left_context.clone(),
            right_context.clone(),
            Some(reservation.token()),
            Duration::from_millis(1),
        )
        .await;
    }
    transfer_flow(&left, &mut receiver, 16).await;
    assert_eq!(left.parallel_connection_status().active_conn_ids.len(), 4);
    assert_eq!(right.parallel_connection_status().active_conn_ids.len(), 4);
}

#[tokio::test]
async fn new_bootstrap_authorizes_a_fresh_epoch_while_old_remote_connections_remain() {
    let (old_left, right, mut receiver) = make_pool(4, Duration::from_millis(1)).await;
    transfer_flow(&old_left, &mut receiver, 8).await;
    let context: ArcPeerContext = Arc::new(ParallelContext::new(4));
    let (tx, _rx) = create_packet_recv_chan();
    let restarted_left = Peer::new(2, tx, context.clone());
    add_connection(
        &restarted_left,
        &right,
        context.clone(),
        context,
        None,
        Duration::from_millis(1),
    )
    .await;
    assert!(
        right.conns.len() > 1,
        "the remote has not observed an empty pool"
    );
    transfer_flow(&restarted_left, &mut receiver, 8).await;
}

#[tokio::test]
async fn remote_with_old_connections_reaches_a_restarted_peer() {
    let (old_left, right, mut receiver) = make_pool(4, Duration::from_millis(1)).await;
    transfer_flow(&old_left, &mut receiver, 8).await;
    let context: ArcPeerContext = Arc::new(ParallelContext::new(4));
    let (tx, mut restarted_rx) = create_packet_recv_chan();
    let restarted_left = Peer::new(2, tx, context.clone());
    add_connection(
        &restarted_left,
        &right,
        context.clone(),
        context,
        None,
        Duration::from_millis(1),
    )
    .await;
    assert!(
        right.conns.len() > 1,
        "the remote has not observed an empty pool"
    );
    // The old connections fail only after the new one joined, so the remote
    // never sees an empty pool and keeps its sending state.
    drop(old_left);
    tokio::time::timeout(Duration::from_secs(10), async {
        while right.conns.len() > 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the remote should drop the failed connections");
    transfer_flow_between(&right, &mut restarted_rx, 8, 2, 1).await;
}

#[tokio::test]
async fn capped_pool_releases_one_old_member_before_protocol_migration() {
    for cap in [3, 16] {
        let mut context = ParallelContext::new(16);
        context.limit = cap;
        context.prefer_disguise = true;
        let context: ArcPeerContext = Arc::new(context);
        let (left_tx, _left_rx) = create_packet_recv_chan();
        let (right_tx, _right_rx) = create_packet_recv_chan();
        let left = Peer::new(2, left_tx, context.clone());
        let right = Peer::new(1, right_tx, context.clone());
        for slot in 0..cap {
            let reservation = if slot == 0 {
                None
            } else {
                Some(reserve_slot(&left).await)
            };
            add_connection(
                &left,
                &right,
                context.clone(),
                context.clone(),
                reservation.as_ref().map(|r| r.token()),
                Duration::from_millis(1),
            )
            .await;
        }
        assert_eq!(left.parallel_connection_status().target, cap);
        assert!(
            left.reserve_parallel_slot_for_protocol(Some("http3"))
                .is_none()
        );
        tokio::time::timeout(Duration::from_secs(2), async {
            while left.conns.len() != cap as usize - 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            left.conns
                .iter()
                .all(|conn| conn.get_stats().latency_us > 0)
        );
        let reservation = left
            .reserve_parallel_slot_for_protocol(Some("http3"))
            .expect("one quota slot is now free for the new protocol");
        assert_eq!(reservation.token().slot, 0);
        assert_eq!(left.conns.len(), cap as usize - 1);
    }
}

#[test]
fn earliest_arrival_paces_members_by_rate_and_weighs_latency() {
    let now = Instant::now();
    // Picks the earliest member for `packets` packets of 1500 bytes sent at
    // once, modelling each member's queue from its rate.
    let schedule = |models: [LaneModel; 2], packets: usize| {
        let mut busy = [None::<Instant>; 2];
        let mut sent = [0; 2];
        for _ in 0..packets {
            let pick = usize::from(
                models[1].arrival(busy[1], now, 1500) < models[0].arrival(busy[0], now, 1500),
            );
            busy[pick] =
                Some(busy[pick].unwrap_or(now).max(now) + models[pick].transmit_time(1500));
            sent[pick] += 1;
        }
        sent
    };
    // 1500 bytes take 120 us at 100 Mbit/s; the far member is 1 ms further.
    let near = LaneModel {
        bps: 100_000_000,
        one_way: Duration::from_micros(500),
    };
    let far = LaneModel {
        bps: 100_000_000,
        one_way: Duration::from_micros(1500),
    };
    // About 1 ms of queue builds on the near member before the far one is
    // earlier; a short burst stays on the near member.
    assert_eq!(schedule([near, far], 8), [8, 0]);
    let [near_sent, far_sent] = schedule([near, far], 40);
    assert!(
        near_sent > far_sent && far_sent > 0,
        "{near_sent} {far_sent}"
    );
    // A three times faster member carries about three quarters of a long burst.
    let fast = LaneModel {
        bps: 300_000_000,
        ..near
    };
    let [_, fast_sent] = schedule([near, fast], 400);
    assert!((280..=320).contains(&fast_sent), "{fast_sent}");
}

/// Holds back, on the receiving side, every packet carrying `marker` until
/// `release`, while the rest of the connection keeps flowing: a stalled
/// stream of an HTTP3 tunnel that spreads flows over several streams.
#[derive(Debug)]
struct HoldingTunnel {
    inner: RingTunnel,
    marker: &'static [u8],
    release: tokio::sync::watch::Receiver<bool>,
}
impl Tunnel for HoldingTunnel {
    fn split(&self) -> SplitTunnel {
        let (mut stream, sink) = self.inner.split();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let (marker, release) = (self.marker, self.release.clone());
        tokio::spawn(async move {
            while let Some(item) = stream.next().await {
                let held = item.as_ref().is_ok_and(|packet| {
                    packet
                        .payload()
                        .windows(marker.len())
                        .any(|window| window == marker)
                });
                if held {
                    let tx = tx.clone();
                    let mut release = release.clone();
                    tokio::spawn(async move {
                        let _ = release.wait_for(|released| *released).await;
                        let _ = tx.send(item);
                    });
                } else if tx.send(item).is_err() {
                    break;
                }
            }
        });
        let stream = futures::stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|item| (item, rx))
        });
        (Box::pin(stream), sink)
    }
    fn info(&self) -> Option<TunnelInfo> {
        self.inner.info()
    }
}

/// A UDP packet of the flow from `port`, tagged with `tag`.
fn flow_packet(port: u16, tag: &[u8]) -> ZCPacket {
    let mut bytes = vec![0; 28 + tag.len()];
    bytes[0] = 0x45;
    let total = bytes.len() as u16;
    bytes[2..4].copy_from_slice(&total.to_be_bytes());
    bytes[9] = 17;
    bytes[12..16].copy_from_slice(&[10, 0, 0, 1]);
    bytes[16..20].copy_from_slice(&[10, 0, 0, 2]);
    bytes[20..22].copy_from_slice(&port.to_be_bytes());
    bytes[22..24].copy_from_slice(&53u16.to_be_bytes());
    bytes[28..].copy_from_slice(tag);
    let mut packet = ZCPacket::new_with_payload(&bytes);
    packet.fill_peer_manager_hdr(1, 2, PacketType::Data as u8);
    packet.flow_hash = crate::packet::flow::parse_flow_hash(&packet);
    assert!(packet.flow_hash.is_some());
    packet
}

#[tokio::test]
async fn a_stalled_packet_holds_back_only_its_own_flow_across_the_pool() {
    let context: ArcPeerContext = Arc::new(ParallelContext::new(4));
    let (left_tx, _left_rx) = create_packet_recv_chan();
    let (right_tx, mut right_rx) = create_packet_recv_chan();
    let left = Arc::new(Peer::new(2, left_tx, context.clone()));
    let right = Arc::new(Peer::new(1, right_tx, context.clone()));
    let (release, released) = tokio::sync::watch::channel(false);
    for slot in 0..4 {
        let reservation = if slot > 0 {
            Some(reserve_slot(&left).await)
        } else {
            None
        };
        let token = reservation.as_ref().map(|r| r.token());
        let work = async {
            let (first, second) = create_ring_socket_pair(64);
            let info = Some(TunnelInfo {
                tunnel_type: "http3".into(),
                ..Default::default()
            });
            let mut local = PeerConn::new_with_peer_id_hint_and_origin(
                1,
                context.clone(),
                Box::new(RingTunnel::new(first, info.clone())),
                Some(2),
                Arc::new(PeerSessionStore::new()),
                PeerConnectionOrigin::Direct,
            );
            let mut remote = PeerConn::new_with_peer_id_hint_and_origin(
                2,
                context.clone(),
                Box::new(HoldingTunnel {
                    inner: RingTunnel::new(second, info),
                    marker: b"HOLD",
                    release: released.clone(),
                }),
                Some(1),
                Arc::new(PeerSessionStore::new()),
                PeerConnectionOrigin::Listener,
            );
            let (l, r) = tokio::join!(
                local.do_handshake_as_client(),
                remote.do_handshake_as_server_ext(|_, _| Ok(()))
            );
            l.unwrap();
            r.unwrap();
            left.add_peer_conn(local).await.unwrap();
            right.add_peer_conn(remote).await.unwrap();
        };
        super::super::parallel::scope_optional(token, work).await;
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while left.send_plan().members.len() < 4 || !left.send_plan().stripe {
            left.send_plan.invalidate();
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the pool must stripe");

    let mut sent = vec![flow_packet(1000, b"A00HOLD")];
    for index in 0..20u8 {
        sent.push(flow_packet(2000, &[b'B', index]));
        if index > 0 && index < 20 {
            sent.push(flow_packet(1000, &[b'A', index]));
        }
    }
    let total = sent.len();
    for packet in sent {
        left.send_msg(packet).await.unwrap();
    }
    let mut order = Vec::new();
    let complete = tokio::time::timeout(Duration::from_secs(5), async {
        while order.len() < total {
            let packet = right_rx.recv().await.unwrap();
            order.push(packet.payload()[28..].to_vec());
            // The stall ends once the other flow has gone through in full.
            if order.iter().filter(|tag| tag[0] == b'B').count() == 20 {
                release.send_replace(true);
            }
        }
    })
    .await;
    assert!(
        complete.is_ok(),
        "nothing may be lost: got {} of {total}: {:?}, waiting {:?}",
        order.len(),
        order
            .iter()
            .map(|tag| String::from_utf8_lossy(&tag[..1]).to_string() + &tag[1].to_string())
            .collect::<Vec<_>>(),
        right.parallel_receiver.state_summary()
    );
    let held = order
        .iter()
        .position(|tag| tag.starts_with(b"A00"))
        .unwrap();
    let last_b = order.iter().rposition(|tag| tag[0] == b'B').unwrap();
    assert!(
        last_b < held,
        "flow B must not wait for flow A's stalled packet: {order:?}"
    );
    let a: Vec<_> = order.iter().filter(|tag| tag[0] == b'A').collect();
    assert!(a[0].starts_with(b"A00"));
    for pair in a[1..].windows(2) {
        assert!(pair[0][1] < pair[1][1], "flow A must stay in order");
    }
    let b: Vec<_> = order.iter().filter(|tag| tag[0] == b'B').collect();
    for pair in b.windows(2) {
        assert!(pair[0][1] < pair[1][1], "flow B must stay in order");
    }
}

/// A UDP packet of flow `port` from `from` to `to`, numbered `seq`, padded
/// to `len` bytes.
fn numbered_flow_packet(from: PeerId, to: PeerId, port: u16, seq: u32, len: usize) -> ZCPacket {
    let mut bytes = vec![0; len.max(32)];
    bytes[0] = 0x45;
    let total = bytes.len() as u16;
    bytes[2..4].copy_from_slice(&total.to_be_bytes());
    bytes[9] = 17;
    bytes[12..16].copy_from_slice(&[10, 0, 0, from as u8]);
    bytes[16..20].copy_from_slice(&[10, 0, 0, to as u8]);
    bytes[20..22].copy_from_slice(&port.to_be_bytes());
    bytes[22..24].copy_from_slice(&5201u16.to_be_bytes());
    bytes[28..32].copy_from_slice(&seq.to_be_bytes());
    let mut packet = ZCPacket::new_with_payload(&bytes);
    packet.fill_peer_manager_hdr(from, to, PacketType::Data as u8);
    packet.flow_hash = crate::packet::flow::parse_flow_hash(&packet);
    packet
}

async fn add_connection_bounded(
    a: &Peer,
    b: &Peer,
    context: ArcPeerContext,
    remote_context: ArcPeerContext,
    token: Option<ParallelMemberToken>,
    cap: usize,
) -> (PeerConnId, PeerConnId) {
    let work = async {
        let (first, second) = bounded_tunnel_pair(
            cap,
            Some(TunnelInfo {
                tunnel_type: "tcp".into(),
                ..Default::default()
            }),
        );
        let mut local = PeerConn::new_with_peer_id_hint_and_origin(
            1,
            context,
            Box::new(first),
            Some(2),
            Arc::new(PeerSessionStore::new()),
            PeerConnectionOrigin::Direct,
        );
        let mut remote = PeerConn::new_with_peer_id_hint_and_origin(
            2,
            remote_context,
            Box::new(second),
            Some(1),
            Arc::new(PeerSessionStore::new()),
            PeerConnectionOrigin::Listener,
        );
        let (left, right) = tokio::join!(
            local.do_handshake_as_client(),
            remote.do_handshake_as_server_ext(|_, _| Ok(()))
        );
        left.unwrap();
        right.unwrap();
        let ids = (local.get_conn_id(), remote.get_conn_id());
        a.add_peer_conn(local).await.unwrap();
        b.add_peer_conn(remote).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if a.conns.get(&ids.0).unwrap().get_stats().latency_us > 0
                    && b.conns.get(&ids.1).unwrap().get_stats().latency_us > 0
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        ids
    };
    super::super::parallel::scope_optional(token, work).await
}

/// Every flow arrives complete and in order while several flows stream both
/// ways at full speed over the pool, as an iperf3 run with its ACKs does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_pool_delivers_every_flow_both_ways() {
    const FLOWS: u16 = 8;
    // More than one sequence window (65536): striping must survive the first
    // lap of the receiver's duplicate-bit window.
    const PACKETS: u32 = 10000;
    let context: ArcPeerContext = Arc::new(ParallelContext::new(4));
    let (left_tx, mut left_rx) = create_packet_recv_chan();
    let (right_tx, mut right_rx) = create_packet_recv_chan();
    let left = Arc::new(Peer::new(2, left_tx, context.clone()));
    let right = Arc::new(Peer::new(1, right_tx, context.clone()));
    for slot in 0..4 {
        let reservation = if slot > 0 {
            Some(reserve_slot(&left).await)
        } else {
            None
        };
        add_connection_bounded(
            &left,
            &right,
            context.clone(),
            context.clone(),
            reservation.as_ref().map(|r| r.token()),
            32,
        )
        .await;
    }
    let send = |peer: Arc<Peer>, from: PeerId, to: PeerId, len: usize| {
        (0..FLOWS)
            .map(move |flow| {
                let peer = peer.clone();
                tokio::spawn(async move {
                    for seq in 0..PACKETS {
                        peer.send_msg(numbered_flow_packet(from, to, 40000 + flow, seq, len))
                            .await
                            .unwrap();
                    }
                })
            })
            .collect::<Vec<_>>()
    };
    async fn receive(rx: &mut PacketRecvChanReceiver, side: &str) -> Result<(), String> {
        let mut next = HashMap::new();
        let mut done = 0;
        while done < FLOWS {
            let Some(packet) = rx.recv().await else {
                return Err("channel closed".into());
            };
            let payload = packet.payload();
            let port = u16::from_be_bytes(payload[20..22].try_into().unwrap());
            let seq = u32::from_be_bytes(payload[28..32].try_into().unwrap());
            let expected = next.entry(port).or_insert(0u32);
            if seq != *expected {
                return Err(format!(
                    "{side} flow {port}: got {seq}, expected {expected}"
                ));
            }
            *expected += 1;
            if *expected == PACKETS {
                done += 1;
            }
        }
        Ok(())
    }
    let forward = send(left.clone(), 1, 2, 1200);
    let backward = send(right.clone(), 2, 1, 80);
    let result = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::try_join!(
            receive(&mut right_rx, "forward"),
            receive(&mut left_rx, "backward")
        )
    })
    .await;
    for task in forward.into_iter().chain(backward) {
        task.abort();
    }
    match result {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => panic!(
            "{error}; left {}, right {}",
            left.parallel_receiver.state_summary(),
            right.parallel_receiver.state_summary()
        ),
        Err(_) => panic!(
            "stalled; left {}, right {}",
            left.parallel_receiver.state_summary(),
            right.parallel_receiver.state_summary()
        ),
    }
}

use std::{
    collections::BTreeSet,
    net::{Ipv4Addr, SocketAddr},
    time::Duration,
};

use futures_util::{stream, StreamExt};
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::{
    net::UdpSocket,
    time::{timeout, timeout_at, Instant},
};
use uuid::Uuid;

const DISCOVERY_PORT: u16 = 3082;
const HTTP_PORT: u16 = 3081;
const MAX_REPLY: usize = 8192;
pub(super) const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Discovery {
    pub host_id: String,
    pub host_name: String,
    pub protocol_version: u32,
    pub tcp_port: u16,
    #[serde(default)]
    pub lan_addresses: Vec<Ipv4Addr>,
}

impl Discovery {
    fn is_valid(&self) -> bool {
        self.protocol_version == PROTOCOL_VERSION && !self.host_id.is_empty() && self.tcp_port != 0
    }
}

pub(super) async fn probe(client: &Client, base: &str) -> Result<Option<Discovery>, String> {
    probe_request(client.get(format!("{base}/_dsh-bridge/discover"))).await
}

pub(super) async fn probe_request(
    request: reqwest::RequestBuilder,
) -> Result<Option<Discovery>, String> {
    let mut response = request
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if response.status() == StatusCode::UNAUTHORIZED {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if body.len() + chunk.len() > MAX_REPLY {
            return Err("discovery response too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    let host: Discovery = serde_json::from_slice(&body).map_err(|error| error.to_string())?;
    if !host.is_valid() {
        return Err("invalid discovery response".into());
    }
    Ok(Some(host))
}

#[derive(Deserialize)]
struct UdpReply {
    #[serde(rename = "type")]
    kind: String,
    nonce: Uuid,
    #[serde(flatten)]
    host: Discovery,
}

fn udp_host(bytes: &[u8], nonce: Uuid) -> Option<Discovery> {
    let reply: UdpReply = serde_json::from_slice(bytes).ok()?;
    (reply.kind == "discovered"
        && reply.nonce == nonce
        && reply.host.is_valid()
        && reply.host.tcp_port == HTTP_PORT
        && Uuid::parse_str(&reply.host.host_id).is_ok())
    .then_some(reply.host)
}

async fn udp_discover(destinations: &[Ipv4Addr]) -> Vec<(Ipv4Addr, Discovery)> {
    let mut found = Vec::new();
    if destinations.is_empty() {
        return found;
    }
    let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await else {
        return found;
    };
    let broadcast =
        destinations.contains(&Ipv4Addr::BROADCAST) && socket.set_broadcast(true).is_ok();
    let nonce = Uuid::new_v4();
    let request =
        json!({"type":"discover", "protocolVersion":PROTOCOL_VERSION, "nonce":nonce}).to_string();
    let mut sent = false;
    for &ip in destinations {
        if ip == Ipv4Addr::BROADCAST && !broadcast {
            continue;
        }
        sent |= socket
            .send_to(request.as_bytes(), (ip, DISCOVERY_PORT))
            .await
            .is_ok();
    }
    if !sent {
        return found;
    }
    let deadline = Instant::now() + Duration::from_millis(1500);
    let mut buffer = [0; MAX_REPLY + 1];
    let mut seen = BTreeSet::new();
    while let Ok(Ok((size, SocketAddr::V4(remote)))) =
        timeout_at(deadline, socket.recv_from(&mut buffer)).await
    {
        let ip = *remote.ip();
        if remote.port() == DISCOVERY_PORT
            && !ip.is_loopback()
            && size <= MAX_REPLY
            && (broadcast || destinations.contains(&ip))
        {
            if let Some(host) = udp_host(&buffer[..size], nonce) {
                if seen.insert(ip) {
                    found.push((ip, host));
                }
            }
        }
    }
    found
}

fn tailscale_ipv4s(status: &Value) -> Vec<Ipv4Addr> {
    if status["BackendState"] != "Running" {
        return Vec::new();
    }
    std::iter::once(&status["Self"])
        .chain(
            status["Peer"]
                .as_object()
                .into_iter()
                .flat_map(|peers| peers.values()),
        )
        .filter_map(|node| node["TailscaleIPs"].as_array())
        .flatten()
        .filter_map(|ip| ip.as_str()?.parse::<Ipv4Addr>().ok())
        .filter(|ip| ip.octets()[0] == 100 && ip.octets()[1] & 0xc0 == 0x40)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

async fn tailscale_nodes() -> Vec<Ipv4Addr> {
    let programs = [
        "tailscale",
        #[cfg(target_os = "macos")]
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        #[cfg(target_os = "macos")]
        "/opt/homebrew/bin/tailscale",
        #[cfg(target_os = "macos")]
        "/usr/local/bin/tailscale",
    ];
    for program in programs {
        let mut command = tokio::process::Command::new(program);
        command.args(["status", "--json"]).kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        if let Ok(Ok(output)) = timeout(Duration::from_secs(2), command.output()).await {
            if output.status.success() {
                if let Ok(status) = serde_json::from_slice(&output.stdout) {
                    return tailscale_ipv4s(&status);
                }
            }
        }
    }
    Vec::new()
}

pub(super) type Candidate = (Discovery, String, &'static str);

fn own_lan_ipv4() -> Option<Ipv4Addr> {
    // UDP connect selects a source address without sending a packet.
    // ponytail: uses the primary broadcast route; enumerate interfaces if secondary NICs need directed scans.
    let socket = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.set_broadcast(true).ok()?;
    socket.connect((Ipv4Addr::BROADCAST, DISCOVERY_PORT)).ok()?;
    let SocketAddr::V4(addr) = socket.local_addr().ok()? else {
        return None;
    };
    let ip = *addr.ip();
    ip.is_private().then_some(ip)
}

async fn scan_lan(client: &Client) -> (Vec<Candidate>, Vec<Candidate>) {
    let mut destinations = vec![Ipv4Addr::BROADCAST];
    destinations.extend(own_lan_ipv4());
    let replies = udp_discover(&destinations).await;
    let mut probes = stream::iter(replies)
        .map(|(ip, host)| async move {
            let base = format!("http://{ip}:{HTTP_PORT}");
            match probe(client, &base).await {
                Ok(Some(verified)) if verified.host_id == host.host_id => {
                    Some((true, (verified, base, "lan")))
                }
                Ok(None) => Some((false, (host, base, "lan"))),
                _ => None,
            }
        })
        .buffer_unordered(12);
    let (mut verified, mut pending) = (Vec::new(), Vec::new());
    while let Some(result) = probes.next().await {
        if let Some((ok, candidate)) = result {
            if ok {
                verified.push(candidate);
            } else {
                pending.push(candidate);
            }
        }
    }
    (verified, pending)
}

async fn scan_tailscale(client: &Client) -> (Vec<Candidate>, Vec<Candidate>) {
    let mut probes = stream::iter(tailscale_nodes().await)
        .map(|ip| async move {
            let base = format!("http://{ip}:{HTTP_PORT}");
            (ip, probe(client, &base).await, base)
        })
        .buffer_unordered(12);
    let (mut verified, mut needs_identity) = (Vec::new(), Vec::new());
    while let Some((ip, result, base)) = probes.next().await {
        match result {
            Ok(Some(host)) => verified.push((host, base, "tailscale")),
            Ok(None) => needs_identity.push(ip),
            Err(_) => (),
        }
    }
    // ponytail: an unpaired peer must allow discovery UDP; a generic HTTP 401 does not identify DSH.
    let pending = udp_discover(&needs_identity)
        .await
        .into_iter()
        .map(|(ip, host)| (host, format!("http://{ip}:{HTTP_PORT}"), "tailscale"))
        .collect();
    (verified, pending)
}

pub(super) fn discovery_client() -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())
}

pub(super) async fn scan() -> Result<(Vec<Candidate>, Vec<Candidate>), String> {
    let client = discovery_client()?;
    let ((mut verified, mut pending), (tail_verified, tail_pending)) =
        tokio::join!(scan_lan(&client), scan_tailscale(&client));
    verified.extend(tail_verified);
    pending.extend(tail_pending);
    Ok((verified, pending))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn udp_reply_must_match_the_scan() {
        let nonce = Uuid::new_v4();
        let mut reply = json!({"type":"discovered", "nonce":nonce, "protocolVersion":1,
            "hostId":Uuid::new_v4(), "hostName":"fixture", "tcpPort":3081});
        assert!(udp_host(reply.to_string().as_bytes(), nonce).is_some());
        assert!(udp_host(reply.to_string().as_bytes(), Uuid::new_v4()).is_none());
        reply["protocolVersion"] = json!(2);
        assert!(udp_host(reply.to_string().as_bytes(), nonce).is_none());
    }

    #[test]
    fn tailscale_includes_self_and_deduplicates_peer_ipv4s() {
        let mut status = json!({"BackendState":"Running", "Self":{"TailscaleIPs":["100.64.0.1", "fd00::1"]},
            "Peer":{"fixture":{"TailscaleIPs":["100.64.0.1", "100.80.0.2", "127.0.0.1"]}}});
        assert_eq!(
            tailscale_ipv4s(&status),
            [Ipv4Addr::new(100, 64, 0, 1), Ipv4Addr::new(100, 80, 0, 2)]
        );
        status["BackendState"] = json!("Stopped");
        assert!(tailscale_ipv4s(&status).is_empty());
    }

    #[tokio::test]
    #[ignore = "requires a local DSH bridge and Tailscale"]
    async fn live_local_discovery() {
        let lan_ip = own_lan_ipv4().expect("own LAN address");
        let tail_ip = std::env::var("DSH_TEST_TAILSCALE_IP")
            .unwrap()
            .parse::<Ipv4Addr>()
            .unwrap();
        let lan_base = format!("http://{lan_ip}:{HTTP_PORT}");
        let tail_base = format!("http://{tail_ip}:{HTTP_PORT}");
        let (verified, pending) = scan().await.unwrap();
        let (local, _, _) = verified
            .iter()
            .find(|(_, url, source)| *source == "tailscale" && *url == tail_base)
            .expect("verified own Tailscale endpoint");
        assert!(pending.iter().any(|(host, url, source)| {
            *source == "lan" && *url == lan_base && host.host_id == local.host_id
        }));
        assert!(udp_discover(&[lan_ip])
            .await
            .iter()
            .any(|(ip, host)| *ip == lan_ip && host.host_id == local.host_id));
        assert!(verified
            .iter()
            .chain(&pending)
            .all(|(_, url, _)| !url.starts_with("http://127.")));
    }
}

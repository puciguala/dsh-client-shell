# Bridge wire protocol v1

外壳遵循 `dsh-client-bridge/protocol.md` 的 JSON/WS v1 契约：发现固定使用 UDP `3082` 和 HTTP `3081`，WS 首帧为 `hello`，presence 5 秒心跳，事件收到即 `ack`，并按 `(hostId,eventId)` 去重。

外壳把每个 Host 的地址按 LAN → manual → Tailscale 排序；发现到已有 `hostId` 时只合并 Endpoint，不改 Host 身份。移动端 UDP 广播不可用时保留手动地址验证。

通知事件带 `hostId` 和 `sessionId` extra，点击通知先切换 Host，再把目标 Session 参数传给 Host 页面。普通浏览器没有 `dshClientId`，不参与 owner 归属。

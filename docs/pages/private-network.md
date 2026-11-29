# A private network

The servers of a group, and an edge, talk over a private network.
Your provider may have one. If not, `lf network` makes one with WireGuard.

```sh
# join edge1, vps1 and vps2 in a private network called lan
lf network add lan edge1 vps1 vps2
# add vps3 later
lf network add lan vps3
# each server's address, its peers and when they last talked
lf network lan
# take vps3 out again; lf network rm lan removes the whole network
lf network rm lan vps3
```

- Each server gets an address from `10.77.0.0/24`, or the next free range. `--subnet` and `--port` choose them for a new network.
- A server without a private address gets its network address as its private address. An edge and pinned services use it.
- Each server makes its own key. The private key never leaves the server; only public keys pass through your computer.
- The servers send UDP to each other on port 51820, or the network's port. landfall opens it in ufw.
  Open it in a cloud firewall in front of the servers yourself.
- The others are reached at the address ssh uses for them. A server behind NAT or a jump host needs that address to reach it.
- It needs systemd. It installs `wireguard-tools` and runs `wg-quick@lf-<name>`, so the network comes back after a reboot.
- A peer whose handshake is missing or older than a few minutes does not get packets: check the firewall in front.
- `lf undo` takes a server's part back on that server. Your local list of networks stays as it was.
- `lf network add` with no new server writes the network to all its servers again. That restarts WireGuard there. It brings back a network that `lf undo` or a reinstall took off.

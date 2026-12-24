# DSH Web Gateway

> [!NOTE]
> This is a fork of [ZHA30/dsh-web-gateway](https://github.com/ZHA30/dsh-web-gateway).
> Upstream targets DeepSeek Harness `0.3.0-rc.4` only; this fork relaxes that, adds a
> sign-in page, a trusted-host allow-list, origin-independent sign-in, and a managed
> frp tunnel (http/subdomain and tcp/port-mapping, including multi-user frps). The
> changes were offered upstream as [PR #4](https://github.com/ZHA30/dsh-web-gateway/pull/4),
> which is still unmerged.

Access DeepSeek Harness Desktop or Web through a local HTTP listener or Cloudflare Tunnel.

> [!NOTE]
> On DSH `0.3.0-rc.4`, run `dsh plugin --profile <profile> add dsh-web-gateway`, restart DSH, and open **Settings → Web Gateway**.

> [!WARNING]
> Both entries grant full DSH owner access, require no sign-in when access control is off, and should use HTTPS or a trusted network because the local listener uses plain HTTP. The login page submits the password over the same plain-HTTP listener, so terminate TLS in front of it.

## Behind a reverse proxy or tunnel

The listener only accepts the authority it binds to, so a proxy that forwards the
browser's original `Host` (frp `type = "http"`, nginx, Caddy, Cloudflare Tunnel with a
custom hostname) is refused with `403 Forbidden`. Name the public authority in
`exposure.trustedHosts`, or in **Settings → Web Gateway → Allowed hostnames**:

```yaml
- id: web-gateway
  config:
    exposure:
      host: 127.0.0.1
      port: 18430
      trustedHosts:
        - dsh.example.com:6001   # exactly this host and port
        - dsh.example.net        # any port on this host
        - https://pinned.example # this scheme only, any port
```

Entries accept a bare `host`, `host:port`, or a scheme-prefixed `http(s)://host[:port]`.
Leaving the list empty trusts only the listen address, which keeps DNS-rebinding
protection intact. A malformed entry is rejected when the configuration loads and is
reported in the settings panel instead of silently denying every request.

## Behind a reverse proxy or tunnel

The listener only accepts the authority it binds to, so a proxy that forwards the
browser's original `Host` (frp `type = "http"`, nginx, Caddy, Cloudflare Tunnel with a
custom hostname) is refused with `403 Forbidden`. Name the public authority in
`exposure.trustedHosts`, or in **Settings → Web Gateway → Allowed hostnames**:

```yaml
- id: web-gateway
  config:
    exposure:
      host: 127.0.0.1
      port: 18430
      trustedHosts:
        - dsh.example.com:6001   # exactly this host and port
        - dsh.example.net        # any port on this host
        - https://pinned.example # this scheme only, any port
```

Entries accept a bare `host`, `host:port`, or a scheme-prefixed `http(s)://host[:port]`.
Leaving the list empty trusts only the listen address, which keeps DNS-rebinding
protection intact. A malformed entry is rejected when the configuration loads and is
reported in the settings panel instead of silently denying every request.

## frp tunnel (self-hosted)

Besides Cloudflare, the plugin can run its own **frpc** against your frps. It keeps a
separate configuration and process, so a system-wide frpc is untouched — just avoid
registering the same subdomain twice.

Set `tunnel.provider: frp` and fill the `frp` block:

```yaml
tunnel:
  enabled: true
  provider: frp
frp:
  serverAddr: frp.example.com
  serverPort: 7000
  executable: ''                       # explicit frpc path; empty uses the managed copy
  user: alice                           # multi-user frps account
  tokenRef: DSH_WEB_GATEWAY_FRP_TOKEN        # shared auth.token
  metadataTokenRef: DSH_WEB_GATEWAY_FRP_META_TOKEN  # per-user metadatas.token
  transport: tls                        # transport.tls.enable
  proxyType: http        # or tcp
  subdomain: dsh         # http only
  publicDomain: frp.example.com
  publicPort: 6001       # TLS port in front of frps; empty uses the vhost HTTP port
  remotePort: 7010       # tcp only
```

The `user` and `metadataToken` fields exist for a multi-user frps running
[fp-multiuser](https://github.com/fatedier/frp): the account name goes to `user`, the
frps-wide secret to `auth.token`, and that account's own token to `metadatas.token`.
Both tokens live in the credential store, never in the generated file. Leave them
empty for a single-token frps.

| Proxy type | Public address | Notes |
|---|---|---|
| `http` | `https://<subdomain>.<publicDomain>:<publicPort>` | frps vhost; a TLS proxy in front supplies HTTPS. The subdomain is added to `trustedHosts` automatically |
| `tcp` | `http://<serverAddr>:<remotePort>` | Plain HTTP end to end, so `secureCookies` is ignored and the sign-in password crosses the wire unencrypted — prefer a VPN |

The binary is downloaded from the official frp release and verified against the
release's published SHA-256, the same way the Cloudflare connector is installed.
A generated `frpc.toml` lives under `~/.dsh/web-gateway/frpc/` and says so: edits are
overwritten on the next start.

## Install from GitHub

Run `dsh plugin --profile <profile> add github:ZHA30/dsh-web-gateway#<commit-sha>` with a trusted commit from v0.3.1 or later. If pnpm requests build approval, add the exact key it prints to `allowBuilds` in the profile’s `pnpm-workspace.yaml` and retry.

## Features

Configure local access, remote access, and access control independently.

- **Local listener** — Choose an IP address and port for direct browser access.
- **Cloudflare Tunnel** — Manage `cloudflared` and connect through a temporary address or a hostname configured in Cloudflare.
- **Access control** — Require the same plugin username and password on both entries, with two sign-in styles:
  - **Basic Auth** — the browser's own credential dialog (default).
  - **Login page** — the gateway serves a sign-in form at `/__gw/login` and keeps visitors signed in with a signed `dsh-web-gateway-session` cookie; sign out at `/__gw/logout`. Useful behind a reverse proxy where a browser dialog is awkward on mobile or when you want an explicit sign-out.
  Sessions are signed with a key derived from the account and password, so rotating the password invalidates every session, while reloading the plugin does not.
- **Workspace directories** — Browse and create directories on the DSH host from either gateway entry.
- **Access links** — Open, copy, or scan the active address.

## References

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)

## Sharing this with others

> [!WARNING]
> The gateway hands out **full owner access** to the DSH host: whoever signs in can run
> commands, read and write files, and drive every session. Treat the password like an SSH
> key.

Before handing a URL to someone else:

1. **Set a strong password.** Never leave the username/password empty — an empty pair turns
   authentication off entirely.
2. **Serve it over HTTPS.** A plain HTTP entry puts the password on the wire in clear text.
   Terminate TLS at the proxy (nginx/Caddy/Cloudflare), or use an frp `http` tunnel behind
   a TLS terminator.
3. **Prefer an `http` frp tunnel over `tcp`.** The `tcp` kind is plain HTTP end to end; the
   plugin suppresses `Secure` cookies there because they would never come back. Use it only
   inside a VPN.
4. **Keep `trustedHosts` minimal.** Each entry widens the set of hostnames the listener
   answers for.
5. **Check the allow-list after changing tunnels.** An `http` frp tunnel adds its own
   hostname automatically; a manual reverse proxy needs its authority added by hand.


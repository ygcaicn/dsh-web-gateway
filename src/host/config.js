import { isIP } from 'node:net'
import z from '@deepseek-ai/schemastery'
import { urlHost, parseTrustedHost } from './proxy.js'

const port = fallback => z.natural().min(1).max(65535).default(fallback)
const reference = fallback => z.string().pattern(/^[A-Za-z_][A-Za-z0-9_]*$/).default(fallback)
export const Config = z.object({
  enabled: z.boolean().default(true),
  exposure: z.object({
    enabled: z.boolean().default(true),
    host: z.string().default('127.0.0.1'),
    port: port(18430),
    // Extra authorities this listener accepts, for use behind a reverse proxy or
    // tunnel that preserves the public Host. Empty by default: only the listener
    // address is trusted, which keeps DNS-rebinding protection intact.
    trustedHosts: z.array(z.string()).default([]),
    // Mark session cookies `Secure` even when the forwarded protocol header says
    // otherwise. A tunnel hop (frp, some CDNs) may rewrite `X-Forwarded-Proto`
    // to `http`, which would otherwise downgrade the cookie.
    secureCookies: z.boolean().default(false),
  }).default({}),
  auth: z.object({
    enabled: z.boolean().default(true),
    // `basic` keeps the HTTP Basic challenge; `page` renders a login page and
    // keeps visitors signed in with a signed session cookie.
    mode: z.union([z.const('basic'), z.const('page')]).default('basic'),
    username: z.string().default('admin'),
    passwordRef: reference('DSH_WEB_GATEWAY_PASSWORD'),
    sessionDays: z.natural().min(1).max(365).default(30),
  }).default({}),
  tunnel: z.object({
    enabled: z.boolean().default(false),
    // `cloudflare` keeps the existing behaviour; `frp` runs a managed frpc.
    provider: z.union([z.const('cloudflare'), z.const('frp')]).default('cloudflare'),
    mode: z.union(['quick', 'token']).default('quick'),
    originPort: port(18431), executable: z.string().min(1).default('cloudflared'),
    publicHostname: z.string().default(''), tokenRef: reference('DSH_WEB_GATEWAY_CF_TOKEN'),
    startupTimeoutMs: z.natural().min(1).max(2147483647).default(30000),
  }).default({}),
  frp: z.object({
    serverAddr: z.string().default(''),
    serverPort: port(7000),
    // Multi-user frps: `user` names the account, `token` is the shared secret, and
    // fp-multiuser expects the per-user token in the login metadata.
    user: z.string().default(''),
    tokenRef: reference('DSH_WEB_GATEWAY_FRP_TOKEN'),
    metadataTokenRef: reference('DSH_WEB_GATEWAY_FRP_META_TOKEN'),
    transport: z.union([z.const('none'), z.const('tls')]).default('tls'),
    proxyType: z.union([z.const('http'), z.const('tcp')]).default('http'),
    subdomain: z.string().default(''),
    publicDomain: z.string().default(''),
    publicPort: port(443),
    remotePort: port(7000),
    // Absolute or PATH-resolved frpc. When set it always wins over the managed
    // download; empty falls back to the managed binary, then to `frpc` on PATH.
    executable: z.string().default(''),
    startupTimeoutMs: z.natural().min(1).max(2147483647).default(30000),
  }).default({}),
}).volatile()

export function validate(config) {
  const { host, port } = config.exposure
  if (!isIP(host) || host.includes('%') || /^(?:0\.0\.0\.0|::|::ffff:0\.0\.0\.0|::ffff:0:0)$/.test(new URL(`http://${urlHost(host)}`).hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('绑定地址必须是具体的 IPv4 或 IPv6 地址')
  }
  if (!config.auth.username.trim() || config.auth.username.includes(':')) throw new Error('账号不能为空或包含冒号')
  for (const entry of config.exposure.trustedHosts ?? []) {
    if (parseTrustedHost(entry) === undefined) throw new Error(`信任的主机名不合法：${entry}`)
  }
  if (config.tunnel.enabled && config.tunnel.mode === 'token' && config.exposure.enabled && host === '127.0.0.1' && port === config.tunnel.originPort) {
    throw new Error('网页入口与 Tunnel 源站不能占用同一端口')
  }
  const hostname = config.tunnel.publicHostname
  if (hostname && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(hostname)) throw new Error('请输入不带协议或路径的公开域名')
}

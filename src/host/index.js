import { Config, validate } from './config.js'
import qrcode from 'qrcode-generator'
import { createAuth } from './auth.js'
import { installDirectoryBrowser } from './directory-browser.js'
import { listenProxy, urlHost } from './proxy.js'
import { startTunnel } from './cloudflare.js'
import { startFrp, trustedHostFor, removeFrpConfig } from './frp.js'
import { managedStatus as frpcStatus, managedPath as frpcPath, managedConfigPath, uninstallManaged as uninstallFrpc, installManaged as installFrpc } from './managed-frpc.js'
import { installManaged, uninstallManaged, managedStatus, managedPath } from './managed-cloudflared.js'

export { Config }
export const name = 'web-gateway'
export const inject = ['webServer', 'connection', 'connection.authentication', 'credentials']
const fingerprint = value => JSON.stringify(value)
const message = error => error instanceof Error ? error.message : String(error)

export async function apply(ctx, config) {
  validate(config.get())
  let stopped = false
  let tail = Promise.resolve()
  let tunnelTask = Promise.resolve()
  let exposure, tunnelListener, tunnel, startup
  let exposureKey, tunnelKey, authKey
  let tokenRevision = 0
  let retryRevision = 0
  let publicUrl
  let managerBusy = false
  let managerProgress
  const qrCache = new Map()
  function qrData(value) {
    if (!qrCache.has(value)) {
      const qr = qrcode(0, 'M')
      qr.addData(value, 'Byte')
      qr.make()
      if (qrCache.size >= 2) qrCache.delete(qrCache.keys().next().value)
      qrCache.set(value, `data:image/svg+xml,${encodeURIComponent(qr.createSvgTag({ cellSize: 4, margin: 16 }))}`)
    }
    return qrCache.get(value)
  }
  const state = { exposure: { phase: 'stopped' }, auth: { passwordConfigured: false }, tunnel: { phase: 'stopped' } }
  const disconnect = () => { exposure?.disconnect(); tunnelListener?.disconnect() }
  const auth = createAuth(ctx, config.get().auth, disconnect)
  await installDirectoryBrowser(ctx, auth)
  function effectiveConfig() {
    const raw = config.get()
    // A profile written before the frp block existed has no such key, so give every
    // read a complete object rather than dereferencing undefined.
    const next = {
      ...raw,
      tunnel: { provider: 'cloudflare', ...raw.tunnel },
      frp: { serverAddr: '', serverPort: 7000, user: '',
        tokenRef: 'DSH_WEB_GATEWAY_FRP_TOKEN',
        metadataTokenRef: 'DSH_WEB_GATEWAY_FRP_META_TOKEN', transport: 'tls',
        proxyType: 'http', subdomain: '', publicDomain: '', publicPort: 443, remotePort: 7000,
        executable: '', startupTimeoutMs: 30000, ...raw.frp },
    }
    if (next.enabled !== false) return next
    return { ...next, exposure: { ...next.exposure, enabled: false }, tunnel: { ...next.tunnel, enabled: false } }
  }
  /** Authority the generated frp tunnel publishes, so the exposure listener accepts it. */
  function frpTrustedHost(next) {
    if (next.tunnel.provider !== 'frp' || !next.tunnel.enabled) return undefined
    return trustedHostFor({ ...next.frp, token: undefined })
  }
  /** Whether the sign-in cookie may carry `Secure` for this configuration. */
  function secureCookieWanted(next) {
    if (next.exposure.secureCookies !== true) return false
    // A plain-HTTP tcp tunnel cannot round-trip a Secure cookie.
    if (next.tunnel.provider === 'frp' && next.tunnel.enabled && next.frp.proxyType === 'tcp') return false
    return true
  }
  /** The allow-list the exposure listener should use: configured entries plus the tunnel's. */
  function effectiveTrustedHosts(next) {
    const hosts = [...(next.exposure.trustedHosts ?? [])]
    const tunnelHost = frpTrustedHost(next)
    if (tunnelHost && !hosts.includes(tunnelHost)) hosts.push(tunnelHost)
    return hosts
  }
  const getTunnelKey = next => fingerprint([next.tunnel.enabled, next.tunnel.provider, next.tunnel.mode, next.tunnel.originPort, next.tunnel.executable, next.tunnel.startupTimeoutMs,
    ...(next.tunnel.mode === 'token' ? [next.tunnel.publicHostname, next.tunnel.tokenRef, tokenRevision] : []), retryRevision])
  async function closeTunnel() {
    publicUrl = undefined
    await tunnel?.stop()
    tunnel = undefined
    await tunnelListener?.close()
    tunnelListener = undefined
  }
  async function reconcile() {
    if (stopped) return
    const next = effectiveConfig()
    const identity = fingerprint([next.auth, next.exposure.enabled || next.tunnel.enabled])
    if (identity !== authKey) {
      // A tcp frp proxy carries plain HTTP, where a Secure cookie would never come
      // back; only the explicit flag or an http-mode tunnel may set it.
      await auth.update({ ...next.auth, secureCookies: secureCookieWanted(next) },
        next.exposure.enabled || next.tunnel.enabled)
      authKey = identity
    }
    state.auth = { passwordConfigured: Boolean((await ctx.credentials.resolve(next.auth.passwordRef))?.value),
      tokenConfigured: Boolean((await ctx.credentials.resolve(next.tunnel.tokenRef))?.value) }
    if (stopped) return
    const key = fingerprint([next.exposure, effectiveTrustedHosts(next)])
    if (key !== exposureKey) {
      await exposure?.close()
      exposure = undefined
      exposureKey = key
      state.exposure = { phase: next.exposure.enabled ? 'starting' : 'stopped' }
      if (next.exposure.enabled && !stopped) {
        try {
          const url = `http://${urlHost(next.exposure.host)}:${next.exposure.port}`
          exposure = await listenProxy({ ...next.exposure, upstreamOrigin: ctx.webServer.getOrigin(), auth, origins: () => [url],
            trustedHosts: effectiveTrustedHosts(next) })
          state.exposure = { phase: 'listening', url: exposure.url }
        } catch (error) { state.exposure = { phase: 'error', error: message(error) } }
      }
    }
    const desired = getTunnelKey(next)
    if (desired === tunnelKey || stopped || managerBusy) return
    startup?.controller.abort(new Error('Tunnel 配置已更新'))
    tunnelKey = desired
    const controller = new AbortController()
    startup = { key: desired, controller }
    state.tunnel = { phase: next.tunnel.enabled ? 'starting' : 'stopping' }
    tunnelTask = tunnelTask.then(async () => {
      try {
        await closeTunnel()
        if (controller.signal.aborted || stopped) return
        if (!next.tunnel.enabled) {
          state.tunnel = { phase: 'stopped' }
          return
        }
        if (next.tunnel.provider === 'frp') {
          if (!next.frp.serverAddr) throw Object.assign(new Error('请填写 frps 地址'), { localeKey: 'missingFrpServer' })
          if (next.frp.proxyType === 'http' && !next.frp.subdomain) throw Object.assign(new Error('请填写 subdomain'), { localeKey: 'missingSubdomain' })
          if (next.frp.proxyType === 'tcp' && !next.frp.remotePort) throw Object.assign(new Error('请填写 remotePort'), { localeKey: 'missingRemotePort' })
          const token = (await ctx.credentials.resolve(next.frp.tokenRef))?.value
          const metadataToken = (await ctx.credentials.resolve(next.frp.metadataTokenRef))?.value
          controller.signal.throwIfAborted()
          const installed = await frpcStatus()
          // An explicit path always wins; otherwise prefer the managed download and
          // fall back to `frpc` on PATH.
          const custom = (next.frp.executable ?? '').trim()
          const executable = custom || (installed.installed ? frpcPath() : 'frpc')
          if (!custom && !installed.installed) throw Object.assign(new Error('请先安装 frpc'), { localeKey: 'missingFrpc' })
          state.tunnel = { phase: 'starting' }
          tunnel = await startFrp({
            ...next.frp,
            token,
            metadataToken,
            executable,
            configPath: await managedConfigPath(),
            // The tunnel must reach this gateway's own listener, not the DSH webserver:
            // the listener is what authenticates visitors and rewrites Host upstream.
          }, `http://${next.exposure.host}:${next.exposure.port}`, controller.signal, error => {
            if (stopped || desired !== tunnelKey || controller.signal.aborted) return
            publicUrl = undefined
            state.tunnel = { phase: 'error', error: message(error) }
            tunnelTask = tunnelTask.then(closeTunnel).catch(error => ctx.logger.warn(message(error)))
          })
          controller.signal.throwIfAborted()
          publicUrl = tunnel.url
          state.tunnel = { phase: 'connected', publicUrl, proxyType: next.frp.proxyType }
          return
        }
        if (next.tunnel.mode === 'token' && !next.tunnel.publicHostname) throw Object.assign(new Error('请填写公开域名'), { localeKey: 'missingHostname' })
        const token = next.tunnel.mode === 'token' ? (await ctx.credentials.resolve(next.tunnel.tokenRef))?.value : undefined
        controller.signal.throwIfAborted()
        if (next.tunnel.mode === 'token' && !token) throw Object.assign(new Error('请先配置 Cloudflare Tunnel token'), { localeKey: 'missingTunnelToken' })
        tunnelListener = await listenProxy({ host: '127.0.0.1', port: next.tunnel.mode === 'quick' ? 0 : next.tunnel.originPort, upstreamOrigin: ctx.webServer.getOrigin(), auth,
          origins: () => [tunnelListener?.url, publicUrl], trustedHosts: next.exposure.trustedHosts })
        controller.signal.throwIfAborted()
        state.tunnel = { phase: 'starting', originUrl: tunnelListener.url }
        const installed = await managedStatus()
        const executable = installed.installed ? managedPath() : next.tunnel.executable
        if (!installed.installed && executable === 'cloudflared') throw Object.assign(new Error('请先安装 cloudflared'), { localeKey: 'missingConnector' })
        tunnel = await startTunnel({ ...next.tunnel, executable }, tunnelListener.url, token, controller.signal, error => {
          if (stopped || desired !== tunnelKey || controller.signal.aborted) return
          publicUrl = undefined
          state.tunnel = { phase: 'error', error: message(error) }
          tunnelTask = tunnelTask.then(closeTunnel).catch(error => ctx.logger.warn(message(error)))
        })
        controller.signal.throwIfAborted()
        publicUrl = tunnel.url
        state.tunnel = { phase: 'connected', originUrl: tunnelListener.url, publicUrl }
      } catch (error) {
        await closeTunnel()
        if (!controller.signal.aborted && !stopped) {
          state.tunnel = { phase: 'error', error: message(error), errorKey: error?.localeKey }
        }
      } finally { if (startup?.controller === controller) startup = undefined }
    }).catch(error => { state.tunnel = { phase: 'error', error: message(error) }; ctx.logger.warn(message(error)) })
  }

  function update() {
    if (stopped) return tail
    if (startup && startup.key !== getTunnelKey(effectiveConfig())) startup.controller.abort(new Error('Tunnel 配置已更新'))
    tail = tail.then(reconcile).catch(error => { ctx.logger.warn(message(error)); state.tunnel = { phase: 'error', error: message(error) } })
    return tail
  }
  const owner = ctx.fiber
  ctx.on('internal/config', (fiber, next) => {
    const raw = next()
    if (fiber === owner) {
      const exposure = { ...raw.exposure }
      for (const key of ['enabled', 'host', 'port']) {
        if (typeof exposure[key] === 'object' && exposure[key] !== null) exposure[key] = config.get().exposure[key]
      }
      validate(Config({ ...raw, exposure }).get())
    }
    return raw
  })
  ctx.on('loader/volatile-update', update)
  ctx.on('credentials/reference-updated', ref => {
    const next = config.get()
    if (ref === next.auth.passwordRef) auth.revoke()
    if (ref === next.tunnel.tokenRef) tokenRevision++
    if (ref === next.frp.tokenRef) tokenRevision++
    if (ref === next.frp.metadataTokenRef) tokenRevision++
    void update()
  })
  // Exact Fetch routes share the Host's authenticated /api carrier, including Desktop IPC.
  for (const method of ['status', 'retryTunnel', 'installCloudflared', 'uninstallCloudflared', 'installFrpc', 'uninstallFrpc']) {
    const endpoint = `web-gateway/${method}`
    ctx.connection.fetch.register({
      path: `/api/${endpoint}`, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        // Connection enforces owner access before dispatching exact Fetch routes.
        let body
        try { body = await request.json() } catch { return new Response('Invalid JSON', { status: 400 }) }
        if (body?.type !== 'client-request' || typeof body.rpcId !== 'string' || body.method !== endpoint) return new Response('Invalid RPC request', { status: 400 })
        const respond = result => Response.json({ type: 'server-response', rpcId: body.rpcId, result })
        const fail = (code, message) => respond({ ok: false, error: { code, message, details: {} } })
        if (method === 'retryTunnel') { retryRevision++; void update() }
        if (method === 'status') {
          const installed = await managedStatus()
          const frpc = await frpcStatus()
          const result = structuredClone({
            ...state,
            cloudflared: { ...installed, busy: managerBusy, progress: managerProgress },
            frpc: { ...frpc, busy: managerBusy, progress: managerProgress },
          })
          for (const [item, key] of [[result.exposure, 'url'], [result.tunnel, 'publicUrl']]) {
            if (item[key]) item.qr = qrData(item[key])
          }
          return respond({ ok: true, value: result })
        }
        if (method === 'installFrpc' || method === 'uninstallFrpc') {
          if (managerBusy) return fail('connectorBusy', '正在处理连接器，请稍后重试。')
          managerBusy = true
          managerProgress = { phase: method === 'installFrpc' ? 'checking' : 'uninstalling' }
          try {
            startup?.controller.abort(new Error('frpc 管理操作'))
            await tail
            await tunnelTask
            await closeTunnel()
            state.tunnel = { phase: 'stopped' }
            if (method === 'installFrpc') await installFrpc(progress => { managerProgress = progress })
            else { await uninstallFrpc(); await removeFrpConfig(await managedConfigPath()) }
          } catch (error) {
            return fail('web-gateway/connector-failed', message(error))
          } finally {
            managerBusy = false
            managerProgress = undefined
            retryRevision++
            void update()
          }
        }
        if (method === 'installCloudflared' || method === 'uninstallCloudflared') {
          if (managerBusy) return fail('connectorBusy', '正在处理连接器，请稍后重试。')
          managerBusy = true
          managerProgress = { phase: method === 'installCloudflared' ? 'checking' : 'uninstalling' }
          try {
            startup?.controller.abort(new Error('cloudflared 管理操作'))
            await tail
            await tunnelTask
            await closeTunnel()
            state.tunnel = { phase: 'stopped' }
            if (method === 'installCloudflared') await installManaged(progress => { managerProgress = progress })
            else await uninstallManaged()
          } catch (error) {
            return fail('web-gateway/connector-failed', message(error))
          } finally {
            managerBusy = false
            managerProgress = undefined
            retryRevision++
            void update()
          }
        }
        return respond({ ok: true, value: structuredClone(state) })
      },
    })
  }
  ctx.effect(() => async () => {
    stopped = true
    startup?.controller.abort(new Error('Web 访问已关闭'))
    disconnect()
    await tail
    await tunnelTask
    await closeTunnel()
    await exposure?.close()
    await auth.close()
  }, 'web-gateway resources')
  // Tunnel startup must not block the Host boot or its settings page.
  void update()
}

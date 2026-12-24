import { createElement as h, useEffect, useRef, useState } from 'react'
import { Button, StateDot, writeClipboard, IconCheckOutlineRegular, IconCloseOutlineRegular, IconCopyOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { Address, Caption, Choice, Field, Section } from './controls.js'

const phases = { enabled: 'enabled', stopped: 'stopped', stopping: 'stopping', starting: 'starting', listening: 'listening', connected: 'connected', error: 'failed' }
const address = 'dsh-resource://web-gateway/status'

function Editor({ snapshot, runtime, save, credentials, retry, manage, t }) {
  const config = snapshot.value
  // A profile saved before these fields existed has no `frp` block, so normalise
  // it here instead of reading through `undefined` and blanking the panel.
  const frp = {
    serverAddr: '', serverPort: 7000, user: '',
    tokenRef: 'DSH_WEB_GATEWAY_FRP_TOKEN',
    metadataTokenRef: 'DSH_WEB_GATEWAY_FRP_META_TOKEN',
    transport: 'tls', proxyType: 'http', subdomain: '', publicDomain: '', publicPort: 443,
    remotePort: 7000, executable: '', ...(config.frp ?? {}),
  }
  const provider = config.tunnel?.provider ?? 'cloudflare'
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [copyMessage, setCopyMessage] = useState('')
  const copyTimer = useRef(null)
  useEffect(() => () => { if (copyTimer.current !== null) clearTimeout(copyTimer.current) }, [])
  const locked = busy || !snapshot.writable
  async function run(action) {
    setBusy(true)
    setError('')
    try { await action() } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  function field(section, key, label, type) {
    return h(Field, { label, description: t(key === 'publicHostname' ? 'hostnameDesc' : key + 'Desc'), type, value: config[section][key], disabled: locked, t,
      commit: value => save([section, key], value) })
  }
  function secret(ref, label, isToken = false) {
    const configured = isToken ? runtime?.auth?.tokenConfigured : runtime?.auth?.passwordConfigured
    // An empty field with a dot placeholder reads as "a password is filled in".
    // Keep the input empty and say the state in the description instead.
    const description = configured
      ? t('secretKeep')
      : t(isToken ? 'secretDesc' : 'passwordDesc')
    return h(Field, { label, description, type: 'password', value: '', placeholder: configured ? t('secretPlaceholder') : '', disabled: locked, t,
      commit: value => {
        if (!isToken) return credentials(ref, value)
        const trimmed = value.trim()
        const command = /(?:^|[\s/\\])cloudflared(?:\.exe)?(?:[\s"']|$)/i.test(trimmed)
        const match = trimmed.match(/(?:\bservice\s+install\s+|--token(?:=|\s+))["']?([A-Za-z0-9_+\/=-]+)["']?(?:\s|$)/i)
        if (command && !match) throw new Error(t('invalidCommand'))
        return credentials(ref, match ? match[1] : trimmed)
      } })
  }
  async function copyOrigin() {
    const copied = await writeClipboard(`http://127.0.0.1:${config.tunnel.originPort}`)
    setCopyMessage(t(copied ? 'copied' : 'copyFailed'))
    if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => { copyTimer.current = null; setCopyMessage('') }, 1000)
  }
  function section(key, title, indicator, ...children) {
    const status = key === 'tunnel' ? runtime?.tunnel : runtime?.exposure
    const address = key === 'tunnel' ? status?.publicUrl : status?.url
    const stoppedHint = key === 'tunnel' ? 'tunnelDesc' : 'entryDesc'
    const description = address
      ? h(Address, { address, qr: status.qr, t })
      : t(status?.phase === 'stopped' ? stoppedHint : phases[status?.phase] || 'reading')
    return h(Section, { title, description, enabled: config.enabled !== false && config[key].enabled !== false, indicator, disabled: locked,
      toggle: value => run(() => config.enabled === false
        ? save([key, 'enabled'], value, [
            { op: 'set', path: ['enabled'], value: true },
            { op: 'set', path: [key === 'exposure' ? 'tunnel' : 'exposure', 'enabled'], value: false },
          ])
        : save([key, 'enabled'], value)) }, ...children)
  }
  const authEnabled = config.auth.enabled !== false
  const authPhase = !authEnabled ? 'stopped'
    : !runtime ? 'starting'
    : runtime.auth.passwordConfigured ? 'enabled' : 'error'
  const entry = runtime?.exposure
  const tunnel = runtime?.tunnel
  const manager = runtime?.cloudflared
  const progress = manager?.progress
  const managerDescription = progress
    ? progress.phase === 'downloading'
      ? `${t('downloading')}${progress.total ? ` ${Math.min(100, Math.round(progress.downloaded / progress.total * 100))}%` : ''}`
      : t({ checking: 'checking', installing: 'installingFile', uninstalling: 'uninstalling' }[progress.phase])
    : manager?.version ? t('version', { version: manager.version }) : t('notInstalled')
  function dot(status) {
    const phase = status ? t(phases[status.phase]) : t('reading')
    const state = status?.phase === 'error' ? 'error' : status?.phase === 'enabled' || status?.phase === 'connected' || status?.phase === 'listening' ? 'done' : status?.phase === 'starting' ? 'ongoing' : 'idle'
    return h('span', { className: 'dsh-wa-dot-wrap', role: 'img', 'aria-label': phase, title: phase }, h(StateDot, { state, size: 8 }))
  }
  return h('div', { className: 'dsh-wa-form' },
    section('exposure', t('entry'), dot(entry),
      h('div', { className: 'dsh-wa-fields' }, field('exposure', 'host', t('host')), field('exposure', 'port', t('port'), 'number')),
      h(Choice, { title: t('secureCookies'), description: t('secureCookiesDesc'),
        value: config.exposure.secureCookies === true ? 'yes' : 'no',
        choices: [['no', t('secureCookiesAuto')], ['yes', t('secureCookiesOn')]], disabled: locked,
        change: value => run(() => save(['exposure', 'secureCookies'], value === 'yes')) }),
      h('div', { className: 'dsh-wa-fields' }, h(Field, { label: t('trustedHosts'),
        description: t('trustedHostsDesc'),
        value: (config.exposure.trustedHosts ?? []).join(', '),
        placeholder: 'dsh.example.com:6001',
        disabled: locked, t,
        commit: value => save(['exposure', 'trustedHosts'],
          value.split(',').map(item => item.trim()).filter(Boolean)) })),
      entry?.error && h('p', { role: 'alert' }, entry.error)),
    h(Section, {
      title: t('authentication'),
      description: t(config.auth.enabled === false ? 'authenticationOff'
        : runtime && !runtime.auth.passwordConfigured ? 'passwordMissing' : 'authenticationDesc'),
      indicator: dot({ phase: authPhase }),
      enabled: authEnabled,
      disabled: locked,
      toggle: enabled => run(() => save(['auth', 'enabled'], enabled)),
    },
    h(Choice, { title: t('authMode'), description: t('authModeDesc'), value: config.auth.mode ?? 'basic',
      choices: [['basic', t('basicMode')], ['page', t('pageMode')]], disabled: locked,
      change: value => run(() => save(['auth', 'mode'], value)) }),
    h('div', { className: 'dsh-wa-fields' }, field('auth', 'username', t('username')),
      secret(config.auth.passwordRef, t('password')))),
    (config.auth.mode === 'page') && h('p', { className: 'dsh-wa-hint' }, t('pageModeHint')),
    section('tunnel', t('tunnelTitle'), dot(tunnel),
      h(Choice, { title: t('tunnelProvider'), description: t('tunnelProviderDesc'),
        value: provider,
        choices: [['cloudflare', 'Cloudflare Tunnel'], ['frp', 'frp (self-hosted)']], disabled: locked,
        change: value => run(() => save(['tunnel', 'provider'], value)) }),
      (provider === 'frp') && h('div', { className: 'dsh-wa-fields' },
        h(Field, { label: t('frpServer'), description: t('frpServerDesc'), value: frp.serverAddr,
          placeholder: 'frp.example.com', disabled: locked, t, commit: v => save(['frp', 'serverAddr'], v) }),
        h(Field, { label: t('frpServerPort'), description: t('frpServerPortDesc'), type: 'number',
          value: frp.serverPort, disabled: locked, t, commit: v => save(['frp', 'serverPort'], Number(v)) }),
        h(Field, { label: t('frpUser'), description: t('frpUserDesc'), value: frp.user,
          placeholder: 'alice', disabled: locked, t, commit: v => save(['frp', 'user'], v) }),
        secret(frp.tokenRef, t('frpToken'))),
      (provider === 'frp') && h('div', { className: 'dsh-wa-fields' },
        secret(frp.metadataTokenRef, t('frpMetadataToken')),
        h(Choice, { title: t('frpTls'), description: t('frpTlsDesc'),
          value: frp.transport === 'tls' ? 'tls' : 'none',
          choices: [['tls', t('frpTlsOn')], ['none', t('frpTlsOff')]], disabled: locked,
          change: value => run(() => save(['frp', 'transport'], value)) })),
      (provider === 'frp') && h(Choice, { title: t('frpProxyType'), description: t('frpProxyTypeDesc'),
        value: frp.proxyType,
        choices: [['http', t('frpHttp')], ['tcp', t('frpTcp')]], disabled: locked,
        change: value => run(() => save(['frp', 'proxyType'], value)) }),
      (provider === 'frp' && frp.proxyType === 'http') && h('div', { className: 'dsh-wa-fields' },
        h(Field, { label: t('frpSubdomain'), description: t('frpSubdomainDesc'), value: frp.subdomain,
          placeholder: 'dsh', disabled: locked, t, commit: v => save(['frp', 'subdomain'], v) }),
        h(Field, { label: t('frpPublicDomain'), description: t('frpPublicDomainDesc'), value: frp.publicDomain,
          placeholder: 'frp.example.com', disabled: locked, t, commit: v => save(['frp', 'publicDomain'], v) }),
        h(Field, { label: t('frpPublicPort'), description: t('frpPublicPortDesc'), type: 'number',
          value: frp.publicPort, disabled: locked, t, commit: v => save(['frp', 'publicPort'], Number(v)) })),
      (provider === 'frp' && frp.proxyType === 'tcp') && h('div', { className: 'dsh-wa-fields' },
        h(Field, { label: t('frpRemotePort'), description: t('frpRemotePortDesc'), type: 'number',
          value: frp.remotePort, disabled: locked, t, commit: v => save(['frp', 'remotePort'], Number(v)) })),
      (provider === 'frp' && frp.proxyType === 'tcp') && h('p', { className: 'dsh-wa-hint' }, t('frpTcpWarning')),
      (provider === 'frp') && h('div', { className: 'dsh-wa-fields' },
        h(Field, { label: t('frpExecutable'), description: t('frpExecutableDesc'), value: frp.executable,
          placeholder: '/usr/local/bin/frpc', disabled: locked, t,
          commit: v => save(['frp', 'executable'], v.trim()) })),
      (provider === 'frp') && h('div', { className: 'dsh-wa-heading' },
        h(Caption, { title: t('connector'), description: runtime?.frpc?.version ? t('version', { version: runtime.frpc.version }) : t('notInstalled') }),
        runtime?.frpc?.installed
          ? h('div', { className: 'dsh-wa-actions' },
              h(Button, { className: 'dsh-wa-action', disabled: busy, onClick: () => run(() => manage('installFrpc')) }, t('update')),
              h(Button, { className: 'dsh-wa-action', disabled: busy, onClick: () => run(() => manage('uninstallFrpc')) }, t('uninstall')))
          : h(Button, { className: 'dsh-wa-action', disabled: busy, onClick: () => run(() => manage('installFrpc')) }, busy ? t('installing') : t('install'))),
      provider === 'cloudflare' && h('div', { className: 'dsh-wa-heading' },
        h(Caption, { title: t('connector'), description: managerDescription }),
        runtime?.cloudflared?.installed
          ? h('div', { className: 'dsh-wa-actions' },
              h(Button, { className: 'dsh-wa-action', disabled: busy, onClick: () => run(() => manage('installCloudflared')) }, t('update')),
              h(Button, { className: 'dsh-wa-action', disabled: busy, onClick: () => run(() => manage('uninstallCloudflared')) }, t('uninstall')))
          : h(Button, { className: 'dsh-wa-action', disabled: busy, onClick: () => run(() => manage('installCloudflared')) }, busy ? t('installing') : t('install'))),
      provider === 'cloudflare' && h(Choice, { title: t('mode'), description: t('modeDesc'), value: config.tunnel.mode, choices: [['quick', t('quickMode')], ['token', t('tokenMode')]],
        disabled: locked, change: value => run(() => save(['tunnel', 'mode'], value)) }),
      provider === 'cloudflare' && config.tunnel.mode === 'token' && h('div', { className: 'dsh-wa-fields' }, field('tunnel', 'publicHostname', t('hostname')),
        secret(config.tunnel.tokenRef, t('tunnelToken'), true)),
      provider === 'cloudflare' && config.tunnel.mode === 'token' && h('div', { className: 'dsh-wa-heading' },
        h(Caption, { title: t('origin'), description: t('copyOrigin') }),
        h('code', null, `http://127.0.0.1:${config.tunnel.originPort}`),
        h(Button, { className: 'dsh-wa-action', onClick: copyOrigin, title: copyMessage || t('copyOriginAddress'), 'aria-label': copyMessage || t('copyOriginAddress') },
          copyMessage ? h(copyMessage === t('copied') ? IconCheckOutlineRegular : IconCloseOutlineRegular) : h(IconCopyOutlineRegular))),
      (tunnel?.error || tunnel?.errorKey) && h('div', null, h('p', { role: 'alert' }, tunnel.errorKey ? t(tunnel.errorKey) : tunnel.error),
        h(Button, { disabled: locked, onClick: () => run(retry) }, t('retry')))),
    error && h('p', { role: 'alert' }, error))
}
export function Panel({ useAccess, useResource, save, credentials, retry, manage, t }) {
  const snapshot = useAccess(value => value)
  const status = useResource(address)
  if (!snapshot.value) return h('p', null, snapshot.status === 'loading' ? t('loading') : t('unavailable'))
  return h('div', null, status.failure && h('p', { className: 'dsh-wa-error' }, status.failure.message),
    h(Editor, { snapshot, runtime: status.value, save, credentials, retry, manage, t }))
}

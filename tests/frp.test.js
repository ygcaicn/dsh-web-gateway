import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { publicAddress, renderFrpConfig, startFrp, trustedHostFor } from '../src/host/frp.js'

const base = {
  serverAddr: 'frp.example.com',
  serverPort: 7000,
  startupTimeoutMs: 5000,
}

test('an http proxy renders a subdomain entry and derives its public URL', () => {
  const config = {
    ...base, proxyType: 'http', subdomain: 'dsh2',
    publicDomain: 'frp.example.com', publicPort: 6001,
  }
  const text = renderFrpConfig(config, 'http://127.0.0.1:18430')
  assert.match(text, /^serverAddr = "frp\.example\.com"$/m)
  assert.match(text, /^type = "http"$/m)
  assert.match(text, /^subdomain = "dsh2"$/m)
  assert.match(text, /^localPort = 18430$/m)
  assert.doesNotMatch(text, /remotePort/)
  // The subdomain entry is served over TLS by the proxy in front of frps.
  assert.equal(publicAddress(config), 'https://dsh2.frp.example.com:6001')
  // The allow-list is portless so a proxy that forwards `Host` without the port still matches.
  assert.equal(trustedHostFor(config), 'dsh2.frp.example.com')
})

test('an http proxy falls back to plain http when no TLS port is published', () => {
  const config = { ...base, proxyType: 'http', subdomain: 'dsh' }
  assert.equal(publicAddress(config), 'http://dsh.frp.example.com')
  assert.equal(trustedHostFor(config), 'dsh.frp.example.com')
})

test('a tcp proxy renders a remote port and needs no trusted host', () => {
  const config = { ...base, proxyType: 'tcp', remotePort: 7010, token: 'token-value' }
  const text = renderFrpConfig(config, 'http://127.0.0.1:18430')
  assert.match(text, /^type = "tcp"$/m)
  assert.match(text, /^remotePort = 7010$/m)
  assert.doesNotMatch(text, /subdomain/)
  assert.match(text, /^auth\.token = "token-value"$/m)
  // A tcp tunnel is plain HTTP on a public port.
  assert.equal(publicAddress(config), 'http://frp.example.com:7010')
  assert.equal(trustedHostFor(config), undefined)
})

test('the token is quoted so a value with quotes cannot break the file', () => {
  const text = renderFrpConfig({ ...base, proxyType: 'tcp', remotePort: 7001, token: 'a"b\\c' }, 'http://127.0.0.1:1')
  assert.match(text, /^auth\.token = "a\\"b\\\\c"$/m)
})

test('tls transport is opt-in and omitted otherwise', () => {
  const off = renderFrpConfig({ ...base, proxyType: 'tcp', remotePort: 7001 }, 'http://127.0.0.1:1')
  const on = renderFrpConfig({ ...base, proxyType: 'tcp', remotePort: 7001, transport: 'tls' }, 'http://127.0.0.1:1')
  assert.doesNotMatch(off, /tls\.enable/)
  assert.match(on, /^transport\.tls\.enable = true$/m)
})

/** A stand-in frpc that prints the readiness line the real client logs. */
async function fakeFrpc(t, body) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-frp-'))
  const executable = join(directory, 'frpc')
  await writeFile(executable, `#!/bin/sh\n${body}\n`)
  await chmod(executable, 0o700)
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, executable, configPath: join(directory, 'frpc.toml') }
}

test('start resolves only after frpc reports the proxy as started', async t => {
  const { executable, configPath } = await fakeFrpc(t,
    'sleep 0.1\necho "[dsh-web-gateway] start proxy success"\nexec sleep 5')
  const config = { ...base, proxyType: 'tcp', remotePort: 7010, executable, configPath }
  const started = await startFrp(config, 'http://127.0.0.1:18430', new AbortController().signal, () => {})
  assert.equal(started.url, 'http://frp.example.com:7010')
  assert.match(await readFile(configPath, 'utf8'), /^remotePort = 7010$/m)
  await started.stop()
})

test('start fails when frpc exits before reporting readiness', async t => {
  const { executable, configPath } = await fakeFrpc(t, 'echo "login failed" >&2\nexit 1')
  const config = { ...base, proxyType: 'tcp', remotePort: 7010, executable, configPath }
  await assert.rejects(
    startFrp(config, 'http://127.0.0.1:18430', new AbortController().signal, () => {}),
    /frpc exited/,
  )
})

test('start times out when frpc never reports readiness', async t => {
  const { executable, configPath } = await fakeFrpc(t, 'exec sleep 10')
  const config = { ...base, startupTimeoutMs: 300, proxyType: 'tcp', remotePort: 7010, executable, configPath }
  await assert.rejects(
    startFrp(config, 'http://127.0.0.1:18430', new AbortController().signal, () => {}),
    /timed out/,
  )
})

test('the token never appears in the failure diagnostic', async t => {
  const { executable, configPath } = await fakeFrpc(t, 'echo "auth failed with s3cr3t-token" >&2\nexit 1')
  const config = { ...base, proxyType: 'tcp', remotePort: 7010, token: 's3cr3t-token', executable, configPath }
  await assert.rejects(
    startFrp(config, 'http://127.0.0.1:18430', new AbortController().signal, () => {}),
    error => !String(error.message).includes('s3cr3t-token'),
  )
})

test('a multi-user frps gets user, shared token and per-user metadata token', () => {
  const config = {
    ...base, proxyType: 'http', subdomain: 'dsh',
    user: 'alice', token: 'shared-secret', metadataToken: 'per-user-secret', transport: 'tls',
  }
  const text = renderFrpConfig(config, 'http://127.0.0.1:18430')
  assert.match(text, /^user = "alice"$/m)
  assert.match(text, /^auth\.method = "token"$/m)
  assert.match(text, /^auth\.token = "shared-secret"$/m)
  // fp-multiuser reads the per-user token from the login metadata.
  assert.match(text, /^metadatas\.token = "per-user-secret"$/m)
  assert.match(text, /^transport\.tls\.enable = true$/m)
})

test('user, metadata token and tls stay out of the file when unset', () => {
  const text = renderFrpConfig({ ...base, proxyType: 'tcp', remotePort: 7010 }, 'http://127.0.0.1:1')
  assert.doesNotMatch(text, /^user =/m)
  assert.doesNotMatch(text, /metadatas\.token/)
  assert.doesNotMatch(text, /tls\.enable/)
})

test('both tokens are redacted from a failure diagnostic', async t => {
  const { executable, configPath } = await fakeFrpc(t,
    'echo "auth failed shared-secret per-user-secret" >&2\nexit 1')
  const config = {
    ...base, proxyType: 'tcp', remotePort: 7010,
    token: 'shared-secret', metadataToken: 'per-user-secret', executable, configPath,
  }
  await assert.rejects(
    startFrp(config, 'http://127.0.0.1:18430', new AbortController().signal, () => {}),
    error => !String(error.message).includes('shared-secret')
      && !String(error.message).includes('per-user-secret'),
  )
})

test('installer asset names carry the version and match the published files', async () => {
  const { assetFor } = await import('../src/host/managed-frpc.js')
  // frp publishes frp_<version>_<os>_<arch>.tar.gz; Windows ships a zip.
  assert.deepEqual(assetFor('darwin', 'arm64', '0.72.1'), {
    asset: 'frp_0.72.1_darwin_arm64.tar.gz',
    inner: 'frp_0.72.1_darwin_arm64/frpc',
  })
  assert.equal(assetFor('linux', 'x64', '0.72.1').asset, 'frp_0.72.1_linux_amd64.tar.gz')
  assert.equal(assetFor('win32', 'x64', '0.72.1').asset, 'frp_0.72.1_windows_amd64.zip')
  assert.equal(assetFor('win32', 'x64', '0.72.1').inner, 'frp_0.72.1_windows_amd64/frpc.exe')
  assert.throws(() => assetFor('aix', 'ppc', '0.72.1'))
})

test('an explicit frpc path is used as given', async t => {
  const { executable, configPath } = await fakeFrpc(t,
    'echo "[dsh-web-gateway] start proxy success"\nexec sleep 5')
  // A path from configuration must be honoured verbatim, with no managed fallback.
  const config = { ...base, proxyType: 'tcp', remotePort: 7010, executable, configPath }
  const started = await startFrp(config, 'http://127.0.0.1:18430', new AbortController().signal, () => {})
  assert.equal(started.url, 'http://frp.example.com:7010')
  await started.stop()
})

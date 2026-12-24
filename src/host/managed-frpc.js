import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'web-gateway', 'frpc')
const binary = join(directory, process.platform === 'win32' ? 'frpc.exe' : 'frpc')
const metadata = join(directory, 'version.json')

/** frp publishes one tarball per platform, with both frpc and frps inside. */
function assetFor(platform, arch) {
  const name = {
    darwin: { arm64: 'darwin_arm64', x64: 'darwin_amd64' },
    linux: { arm64: 'linux_arm64', x64: 'linux_amd64' },
    win32: { x64: 'windows_amd64' },
  }[platform]?.[arch]
  if (name === undefined) throw new Error('此系统架构没有受支持的 frpc 安装包')
  return { asset: `frp_${name}.tar.gz`, inner: `frp_${name}/frpc${platform === 'win32' ? '.exe' : ''}` }
}

export async function managedStatus() {
  try {
    const data = JSON.parse(await readFile(metadata, 'utf8'))
    await access(binary)
    return { installed: true, version: data.version }
  } catch { return { installed: false } }
}

export function managedPath() { return binary }

export async function managedConfigPath() { return join(directory, 'frpc.toml') }

export async function uninstallManaged() {
  await rm(binary, { force: true })
  await rm(metadata, { force: true })
}

export async function installManaged(onProgress = () => {}) {
  const { asset: assetName, inner } = assetFor(process.platform, process.arch)
  const request = async url => {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(300000),
      headers: { 'User-Agent': 'dsh-web-gateway' },
      redirect: 'follow',
    })
    if (!response.ok) throw new Error(`下载失败 (HTTP ${response.status})`)
    return response
  }
  onProgress({ phase: 'checking' })
  const release = await request('https://api.github.com/repos/fatedier/frp/releases/latest').then(body => body.json())
  const asset = release.assets?.find(item => item.name === assetName)
  if (!asset) throw new Error(`未找到 ${assetName}`)
  if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')) throw new Error('官方安装包未提供校验值')

  const response = await request(asset.browser_download_url)
  const total = Number(response.headers.get('content-length')) || asset.size || 0
  const chunks = []
  let downloaded = 0
  onProgress({ phase: 'downloading', downloaded, total })
  for await (const chunk of response.body) {
    chunks.push(chunk)
    downloaded += chunk.length
    onProgress({ phase: 'downloading', downloaded, total })
  }
  const bytes = Buffer.concat(chunks)
  onProgress({ phase: 'installing' })
  if (createHash('sha256').update(bytes).digest('hex') !== asset.digest.slice(7)) throw new Error('安装包校验失败')

  await mkdir(directory, { recursive: true, mode: 0o700 })
  const archive = join(directory, `.download-${randomUUID()}`)
  try {
    await writeFile(archive, bytes, { mode: 0o600 })
    // Both platforms ship a gzipped tar containing frpc and frps; extract only frpc.
    const executable = (await exec('tar', ['-xOzf', archive, inner], {
      encoding: 'buffer', maxBuffer: 150 * 1024 * 1024,
    })).stdout
    if (!executable?.length) throw new Error('安装包内未找到 frpc')
    const candidate = archive + '.bin'
    await writeFile(candidate, executable, { mode: 0o700 })
    await chmod(candidate, 0o700)
    await rename(candidate, binary)
    await writeFile(metadata, JSON.stringify({ version: release.tag_name }), { mode: 0o600 })
  } finally {
    await rm(archive, { force: true })
    await rm(archive + '.bin', { force: true })
  }
}

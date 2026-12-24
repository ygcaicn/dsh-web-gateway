import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'web-gateway', 'frpc')
const binary = join(directory, process.platform === 'win32' ? 'frpc.exe' : 'frpc')
const metadata = join(directory, 'version.json')

/**
 * frp publishes one archive per platform with both frpc and frps inside. The
 * file name carries the version (`frp_0.72.1_darwin_arm64.tar.gz`), and Windows
 * ships a zip rather than a tarball.
 */
export function assetFor(platform, arch, version) {
  const target = {
    darwin: { arm64: 'darwin_arm64', x64: 'darwin_amd64' },
    linux: { arm64: 'linux_arm64', x64: 'linux_amd64' },
    win32: { arm64: 'windows_arm64', x64: 'windows_amd64' },
  }[platform]?.[arch]
  if (target === undefined) throw new Error('此系统架构没有受支持的 frpc 安装包')
  const extension = platform === 'win32' ? 'zip' : 'tar.gz'
  return {
    asset: `frp_${version}_${target}.${extension}`,
    inner: `frp_${version}_${target}/frpc${platform === 'win32' ? '.exe' : ''}`,
  }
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
  if (!{ darwin: 1, linux: 1, win32: 1 }[process.platform]) throw new Error('此系统架构没有受支持的 frpc 安装包')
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
  const version = String(release.tag_name ?? '').replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('无法确定 frp 版本')
  const { asset: assetName, inner } = assetFor(process.platform, process.arch, version)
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
    // Each archive holds both frpc and frps; extract only the client.
    let executable
    if (process.platform === 'win32') {
      // Windows releases are zip files; expand to a scratch directory and read frpc.exe.
      const scratch = archive + '.dir'
      try {
        await mkdir(scratch, { recursive: true })
        await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command',
          `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${scratch}' -Force`])
        executable = await readFile(join(scratch, inner.replaceAll('/', sep)))
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    } else {
      executable = (await exec('tar', ['-xOzf', archive, inner], {
        encoding: 'buffer', maxBuffer: 150 * 1024 * 1024,
      })).stdout
    }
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

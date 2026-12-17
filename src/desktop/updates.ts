import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { pipeline } from "node:stream/promises"
import { Readable, Transform } from "node:stream"
import { join } from "node:path"
import { check } from "../shared/safety.ts"

const repo = "meaterick/agentrick"
const latest = `https://api.github.com/repos/${repo}/releases/latest`
const allowed = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
])

export interface Release {
  version: string
  url: string
  name: string
  digest: string
  size: number
}

function parts(value: string) {
  check(/^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(value), "정식 버전 형식 오류")
  return value.split(".").map(Number)
}

export function releaseFor(current: string, payload: unknown): Release | undefined {
  const release = payload as {
    tag_name: string
    draft: boolean
    prerelease: boolean
    assets: Record<string, unknown>[]
  }
  check(
    release &&
      release.draft === false &&
      release.prerelease === false &&
      typeof release.tag_name === "string" &&
      release.tag_name.startsWith("v"),
    "정식 릴리스 정보를 확인할 수 없습니다.",
  )
  const version = release.tag_name.slice(1)
  const installed = parts(current)
  const available = parts(version)
  const firstChange = available.findIndex((v, i) => v !== installed[i])
  if (firstChange < 0 || available[firstChange] < installed[firstChange]) return
  const name = `Agentrick-Setup-${version}.exe`
  const url = `https://github.com/${repo}/releases/download/v${version}/${name}`
  const matches = release.assets?.filter((item) => item.name === name)
  check(matches?.length === 1, "Windows 설치 파일을 찾을 수 없습니다.")
  const { digest, size, state, browser_download_url } = matches[0]
  check(
    state === "uploaded" &&
      browser_download_url === url &&
      typeof digest === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(digest) &&
      typeof size === "number" &&
      Number.isInteger(size) &&
      size > 0 &&
      size <= 512 * 1024 * 1024,
    "배포 파일의 출처 또는 SHA-256을 확인할 수 없습니다.",
  )
  return { version, url, name, size, digest }
}

export async function checkLatest(version: string) {
  const response = await fetch(latest, {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "User-Agent": "Agentrick/" + version,
      Accept: "application/vnd.github+json",
    },
  })
  if (response.status === 404) return
  check(response.ok, `업데이트 확인 실패 (HTTP ${response.status})`)
  return releaseFor(version, await response.json())
}

async function installerResponse(url: string) {
  const signal = AbortSignal.timeout(180000)
  for (let n = 0; n < 5; n++) {
    const target = new URL(url)
    check(
      target.protocol === "https:" &&
        !target.port &&
        !target.username &&
        !target.password &&
        allowed.has(target.hostname),
      "잘못된 다운로드 주소입니다.",
    )
    const response = await fetch(target, { redirect: "manual", signal })
    if (response.ok && response.body) return response.body
    const next = response.headers.get("location")
    await response.body?.cancel()
    check(
      [301, 302, 303, 307, 308].includes(response.status) && next,
      `다운로드 실패 (HTTP ${response.status})`,
    )
    url = new URL(next, target).href
  }
  throw new Error("리디렉션 횟수를 초과했습니다.")
}

export async function download(release: Release, folder: string) {
  const root = await mkdtemp(join(folder, "agentrick-update-"))
  const target = join(root, release.name)
  try {
    const source = await installerResponse(release.url)
    let size = 0
    const hash = createHash("sha256")
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length
        if (size > release.size) return done(new Error("배포 파일 크기 초과"))
        hash.update(chunk)
        done(null, chunk)
      },
    })
    await pipeline(Readable.from(source), verify, createWriteStream(target, { flags: "wx", mode: 0o700 }))
    check(
      size === release.size && "sha256:" + hash.digest("hex") === release.digest,
      "설치 파일 무결성 검증 실패",
    )
    return target
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

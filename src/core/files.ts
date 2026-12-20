import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { createTwoFilesPatch } from "diff"
import type { Change, Folder } from "../shared/model.ts"
import { check, clean, redact, relativePath } from "../shared/safety.ts"

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT"

export function directory(input: string) {
  check(path.isAbsolute(input) && !input.split(/[\\/]/).includes(".."), "기존 폴더를 선택하세요.")
  const resolved = path.resolve(input)
  const root = path.parse(resolved).root
  check(resolved !== root, "드라이브 전체를 등록할 수 없습니다.")
  let current = root
  for (const component of resolved.slice(root.length).split(path.sep)) {
    current = path.join(current, component)
    const stat = fs.lstatSync(current)
    check(stat.isDirectory() && !stat.isSymbolicLink(), "링크와 정션은 사용할 수 없습니다.")
  }
  const actual = fs.realpathSync.native(resolved)
  if (path.relative(resolved, actual)) {
    // Windows Temp often contains an 8.3 user name. Match the physical directory
    // after checking every component for reparse points, then keep the long path.
    const original = fs.lstatSync(resolved, { bigint: true })
    const canonical = fs.lstatSync(actual, { bigint: true })
    check(
      process.platform === "win32" && original.dev === canonical.dev && original.ino === canonical.ino,
      "실제 폴더 위치를 확인할 수 없습니다.",
    )
  }
  return actual
}

export function overlaps(a: string, b: string) {
  const within = (parent: string, candidate: string) => {
    const diff = path.relative(parent, candidate)
    return diff !== ".." && !diff.startsWith(".." + path.sep) && !path.isAbsolute(diff)
  }
  return within(a, b) || within(b, a)
}

// Pin the parent on Linux; on Windows inspect every path component and the opened file's identity.
function withFile<T>(resource: Folder, name: string, operation: (target: string, stat?: fs.Stats) => T) {
  const input = path.join(resource.root, relativePath(name))
  const parent = directory(path.dirname(input))
  const full = path.join(parent, path.basename(input))
  let dir: number | undefined
  try {
    let target = full
    if (process.platform === "linux") {
      dir = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
      const ref = `/proc/self/fd/${dir}`
      check(fs.realpathSync.native(ref) === parent, "폴더가 변경되었습니다.")
      target = path.join(ref, path.basename(full))
    }
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (stat) {
      check(
        stat.isFile() &&
          !stat.isSymbolicLink() &&
          stat.nlink === 1 &&
          path.relative(fs.realpathSync.native(target), full) === "",
        "링크, 정션 및 특수 파일은 사용할 수 없습니다.",
      )
    }
    return operation(target, stat)
  } finally {
    if (dir !== undefined) fs.closeSync(dir)
  }
}

function readRawText(resource: Folder, name: string, optional: boolean): string | null {
  return withFile(resource, name, (target, stat) => {
    if (!stat && optional) return null
    check(stat, `${name} 파일이 없습니다.`)
    const fd = fs.openSync(
      target,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
    )
    try {
      const info = fs.fstatSync(fd)
      check(
        info.dev === stat.dev && info.ino === stat.ino && info.nlink === 1 && info.isFile(),
        "파일이 변경되었습니다.",
      )
      const buffer = Buffer.alloc(262145)
      let offset = 0
      while (offset < buffer.length) {
        const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null)
        if (!count) break
        offset += count
      }
      check(offset < buffer.length, "256 KiB 이하의 파일을 선택하세요.")
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        buffer.subarray(0, offset),
      )
      check(!text.includes("\0"), "256 KiB 이하의 UTF-8 텍스트를 사용하세요.")
      return text
    } finally {
      fs.closeSync(fd)
    }
  })
}

export function readFile(resource: Folder, name: string, optional = false): string | null {
  const text = readRawText(resource, name, optional)
  return text === null ? null : clean(text)
}

export function readFilePreview(resource: Folder, name: string): string {
  const text = readRawText(resource, name, false) ?? ""
  return redact(text)
}

export function writeFile(resource: Folder, name: string, text: string) {
  check(resource.write, "읽기 전용 폴더입니다.")
  clean(text)
  withFile(resource, name, (target, stat) => {
    const temp = path.join(path.dirname(target), ".agentrick-" + randomUUID())
    const fd = fs.openSync(temp, "wx", 0o600)
    try {
      try {
        if (stat && process.platform !== "win32") fs.fchmodSync(fd, stat.mode & 0o777)
        fs.writeFileSync(fd, text)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      const now = fs.lstatSync(target, { throwIfNoEntry: false })
      check(now?.ino === stat?.ino && now?.mtimeMs === stat?.mtimeMs, "대상 파일이 변경되었습니다.")
      fs.renameSync(temp, target)
    } finally {
      try {
        fs.unlinkSync(temp)
      } catch (err) {
        if (!missing(err)) throw err
      }
    }
  })
}

export function diff(name: string, before: string | null, after: string): Change {
  const patch = createTwoFilesPatch(
    before === null ? "/dev/null" : "a/" + name,
    "b/" + name,
    before ?? "",
    after,
    "",
    "",
    { timeout: 200 },
  )
  return {
    path: name,
    change: before === null ? "created" : "modified",
    diff: patch ?? "변경량이 많아 비교 시간이 초과되었습니다.",
  }
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "release",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  "coverage",
  "out",
  "target",
  "__pycache__",
  ".venv",
  "venv",
])

const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp4",
  ".mp3",
  ".wav",
  ".mov",
  ".wasm",
  ".node",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".lockb",
])

const SENSITIVE_NAME =
  /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx|crt|jks)$|^id_(?:rsa|ed25519|ecdsa)|credentials|secret)/i

export function listFiles(resource: Folder, maxFiles = 200, maxDepth = 4): string[] {
  const root = directory(resource.root)
  const results: string[] = []

  function walk(current: string, prefix: string, depth: number) {
    if (results.length >= maxFiles || depth > maxDepth) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (results.length >= maxFiles) break
      if (entry.isSymbolicLink()) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        walk(path.join(current, entry.name), rel, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (SENSITIVE_NAME.test(entry.name)) continue
      if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue
      try {
        const stat = fs.lstatSync(path.join(current, entry.name))
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > 262144) continue
        results.push(relativePath(rel))
      } catch {
        // Ignore restricted or invalid relative paths.
      }
    }
  }

  walk(root, "", 0)
  return results
}


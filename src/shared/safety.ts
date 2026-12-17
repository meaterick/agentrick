const credential =
  /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)|\b(?:sk-(?:proj-|ant-)?[\w-]{10,}|gh[pousr]_\w{10,}|github_pat_\w+|AKIA[A-Z0-9]{16}|AIza[\w-]{20,}|Bearer\s+[\w.+/=-]{6,})|\b(?:[\w-]*api[_-]?key|[\w-]*token|password|[\w-]*secret|authorization)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n,}]+)/gi

export function redact(text: string) {
  return text.replace(credential, "[REDACTED]")
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function clean(text: string) {
  check(
    typeof text === "string" && !text.includes("\0") && new TextEncoder().encode(text).length <= 262144,
    "256 KiB 이하의 UTF-8 텍스트를 사용하세요.",
  )
  check(redact(text) === text, "자격 정보로 보이는 값이 있습니다.")
  return text
}

const protectedName =
  /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.codex|\.claude|\.gemini|\.npmrc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)(?:\..*)?)$|\.(?:pem|key|pfx|p12|kdbx)$/i
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?: *\.|$)/i

export function relativePath(value: string) {
  clean(value)
  check(value.length <= 512 && !/[\x00-\x1f<>:"\\|?*]/.test(value), "폴더 안의 상대 경로를 사용하세요.")
  for (const part of value.split("/")) {
    check(
      part && !/[. ]$/.test(part) && !reserved.test(part) && !protectedName.test(part),
      "상대 경로에 허용되지 않는 파일명 또는 경로가 있습니다.",
    )
  }
  return value
}

export function errorText(error: unknown) {
  if (error instanceof Error && "code" in error && "path" in error) {
    return `파일 작업 실패 (${String(error.code)}) · 경로와 권한을 확인하세요.`
  }
  return redact(error instanceof Error ? error.message : "요청을 처리할 수 없습니다.").slice(0, 700)
}

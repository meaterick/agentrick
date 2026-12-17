import { check } from "../shared/safety.ts"

export class Remote {
  private url: string
  private secret: string
  constructor(port: number, secret: string) {
    check(Number.isInteger(port) && port >= 1 && port <= 65535, "SSH 터널 포트를 확인하세요.")
    check(/^[\w-]{32,256}$/.test(secret), "워커 토큰을 입력하세요.")
    this.url = `http://127.0.0.1:${port}/rpc`
    this.secret = secret
  }
  async call(method: string, args: unknown[]) {
    const response = await fetch(this.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + this.secret },
      body: JSON.stringify({ method, args }),
    }).catch(() => {
      throw new Error("워커에 연결할 수 없습니다. SSH 터널과 포트를 확인하세요.")
    })
    const payload = (await response.json()) as { error?: string; result: unknown }
    check(response.ok && !payload.error, payload.error || "워커 요청 실패")
    return payload.result
  }
}

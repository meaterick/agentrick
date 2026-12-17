import { createServer, type ServerResponse } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { Runtime, dispatch } from "./runtime.ts"
import { check, errorText } from "../shared/safety.ts"

function reply(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
  res.end(JSON.stringify(data))
}
function main() {
  const {
    positionals: [command, name, folder],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      data: { type: "string" },
      port: { type: "string", default: "8765" },
      slots: { type: "string", default: "2" },
      write: { type: "boolean" },
      "token-file": { type: "string" },
    },
  })
  if (command === "init-token" && name) {
    writeFileSync(name, randomBytes(36).toString("base64url") + "\n", { mode: 0o600, flag: "wx" })
    return
  }
  check(values.data, "--data 경로가 필요합니다.")
  if (command === "approve" && name && folder) {
    const runtime = new Runtime(values.data, 1, true)
    try {
      console.log(runtime.register(folder, name, !!values.write))
    } finally {
      void runtime.close()
    }
    return
  }
  const file = values["token-file"]
  check(command === "serve" && file, "serve --token-file 파일을 지정하세요.")
  if (process.platform !== "win32")
    check((statSync(file).mode & 0o077) === 0, "워커만 토큰 파일에 접근할 수 있습니다.")
  const secret = readFileSync(file, "utf8").trim()
  check(/^[\w-]{32,256}$/.test(secret), "워커 토큰이 잘못되었습니다.")
  const expected = Buffer.from("Bearer " + secret)
  const runtime = new Runtime(values.data, Number(values.slots), true)
  const server = createServer({ requestTimeout: 12000, headersTimeout: 10000 }, async (req, res) => {
    const actual = Buffer.from(req.headers.authorization ?? "")
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return reply(res, 401, { error: "워커 인증에 실패했습니다." })
    }
    if (
      req.method !== "POST" ||
      req.url !== "/rpc" ||
      req.headers["content-type"]?.split(";")[0] !== "application/json"
    ) {
      return reply(res, 404, { error: "요청 경로 오류" })
    }
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        check(size <= 1048576, "요청은 최대 1 MiB입니다.")
        chunks.push(chunk)
      }
      const { method, args } = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      reply(res, 200, { result: dispatch(runtime, method, args) })
    } catch (error) {
      reply(res, 400, { error: errorText(error) })
    }
  })
  server.listen(Number(values.port), "127.0.0.1", () => {
    const address = server.address()
    if (address && typeof address !== "string") console.log(`Agentrick worker 127.0.0.1:${address.port}`)
  })
  const stop = () => server.close(() => void runtime.close())
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}
main()

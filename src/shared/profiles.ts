import { z } from "zod"
import { check } from "./safety.ts"
import type { Overview, Preferences } from "./model.ts"

const mock = (name: string, group: string) => ({ name, group, reason: "" })
export const catalog: Overview["catalog"] = {
  mock: mock("Mock · 기본", "mock-chat"),
  "mock-a": mock("Mock A · 파일 수정 후 소진", "mock-shared"),
  "mock-shared": mock("Mock A2 · 공유 한도", "mock-shared"),
  "mock-b": mock("Mock B · 이어서 작업", "mock-b"),
  "mock-rate": mock("Mock · 일시적 제한", "mock-rate"),
  "mock-renew": mock("Mock · 재개 시 한도 갱신", "mock-renew"),
  "mock-empty": mock("Mock · 한도 소진", "mock-empty"),
  "mock-auth": mock("Mock · 인증 실패", "mock-auth"),
  "mock-failure": mock("Mock · 일반 오류", "mock-failure"),
  "mock-unknown": mock("Mock · 분류 불가", "mock-unknown"),
  "mock-policy": mock("Mock · 정책 중단", "mock-policy"),
  codex: {
    name: "Codex",
    group: "codex",
    reason: "포함량 소진 뒤 기존 크레딧이 자동으로 사용될 수 있습니다.",
  },
  claude: {
    name: "Claude Code",
    group: "claude",
    reason: "공식 웹에서 직접 로그인해야 하며 추가 사용량 설정은 앱에서 확인할 수 없습니다.",
  },
  gemini: {
    name: "Antigravity / Gemini",
    group: "google",
    reason: "Antigravity 원격 에이전트는 비대화형 출력 모드를 지원하지 않습니다.",
  },
  deepseek: {
    name: "Command Code / DeepSeek",
    group: "deepseek",
    reason: "추가 크레딧 사용을 차단할 수 없고 클라우드 실행에는 시간 요금이 붙습니다.",
  },
}
export const defaults: Preferences = { order: ["mock"], retries: 2, delay_ms: 100 }
export const preferences = z
  .strictObject({
    order: z.array(z.string()).min(1).max(Object.keys(catalog).length),
    retries: z.int().min(0).max(6),
    delay_ms: z.int().min(0).max(10000),
  })
  .superRefine(({ order }, ctx) => {
    if (new Set(order).size !== order.length)
      ctx.addIssue({ code: "custom", message: "프로필 순서에 중복이 있습니다." })
    for (const id of order) {
      if (!Object.hasOwn(catalog, id) || catalog[id].reason) {
        ctx.addIssue({ code: "custom", message: catalog[id]?.reason || "사용할 수 없는 프로필입니다." })
      }
    }
  })

export function verifyProfiles(settings: Preferences) {
  const result = preferences.safeParse(settings)
  check(result.success, result.error?.issues[0].message ?? "프로필 설정을 확인하세요.")
  return result.data
}

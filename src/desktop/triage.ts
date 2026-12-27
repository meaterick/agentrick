import {
  EXTERNAL_AGENTS,
  type ApprovalLevel,
  type AssistantConfig,
  type DelegationChannel,
  type DelegationItem,
  type ExternalAgentId,
  type IntentCategory,
  type PersonalFact,
  type TriageProposal,
} from "../shared/assistant.ts"
import { clean, redact } from "../shared/safety.ts"

const SENSITIVE_SECRET_PATTERN =
  /(?:비밀번호|패스워드|계좌번호|카드번호|주민등록번호|cvc|cvv|pin\s*번호|password\s*[:=]|api[_-]?key\s*[:=]|bearer\s+[a-z0-9._-]{8,}|sk-[a-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b|\b\d{6}-?[1-4]\d{6}\b)/i

export function containsSensitiveSecret(text: string): boolean {
  return SENSITIVE_SECRET_PATTERN.test(text) || redact(text) !== text
}

const WEEKDAY_KO: Record<string, number> = {
  일: 0,
  월: 1,
  화: 2,
  수: 3,
  목: 4,
  금: 5,
  토: 6,
}

export function parseNaturalDateTime(
  text: string,
  nowMs = Date.now(),
): { timestamp: number; matchedText: string } | null {
  const now = new Date(nowMs)

  // 1. Relative minutes / hours: "30분 뒤", "2시간 후", "in 45 minutes"
  const relMin = text.match(/(\d{1,3})\s*(?:분|min(?:ute)?s?)\s*(?:뒤|후|later)/i)
  if (relMin) {
    const mins = Number(relMin[1])
    if (mins > 0 && mins <= 1440) {
      return { timestamp: Math.floor((nowMs + mins * 60_000) / 1000), matchedText: relMin[0] }
    }
  }
  const relHour = text.match(/(\d{1,2})\s*(?:시간|hours?|hrs?)\s*(?:뒤|후|later)/i)
  if (relHour) {
    const hrs = Number(relHour[1])
    if (hrs > 0 && hrs <= 168) {
      return { timestamp: Math.floor((nowMs + hrs * 3_600_000) / 1000), matchedText: relHour[0] }
    }
  }

  let hasDate = false
  let hasTime = false
  const target = new Date(nowMs)
  target.setSeconds(0, 0)
  const matchedParts: string[] = []

  // 2. Absolute date: YYYY-MM-DD or MM/DD or N월 N일
  const isoDate = text.match(/\b(20\d{2})[-./](\d{1,2})[-./](\d{1,2})\b/)
  const koDate = text.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/)
  if (isoDate) {
    target.setFullYear(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]))
    hasDate = true
    matchedParts.push(isoDate[0])
  } else if (koDate) {
    const m = Number(koDate[1])
    const d = Number(koDate[2])
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      target.setMonth(m - 1, d)
      if (target.getTime() < nowMs - 86_400_000) target.setFullYear(target.getFullYear() + 1)
      hasDate = true
      matchedParts.push(koDate[0])
    }
  } else if (/(?:오늘|금일|\btoday\b)/i.test(text)) {
    hasDate = true
    matchedParts.push("오늘")
  } else if (/(?:내일|명일|\btomorrow\b)/i.test(text)) {
    target.setDate(target.getDate() + 1)
    hasDate = true
    matchedParts.push("내일")
  } else if (/모레/.test(text)) {
    target.setDate(target.getDate() + 2)
    hasDate = true
    matchedParts.push("모레")
  } else if (/글피/.test(text)) {
    target.setDate(target.getDate() + 3)
    hasDate = true
    matchedParts.push("글피")
  } else {
    const wk = text.match(/(이번\s*주|다음\s*주)?\s*([월화수목금토일])요일/)
    if (wk) {
      const wantDay = WEEKDAY_KO[wk[2]]
      const currDay = now.getDay()
      let diff = wantDay - currDay
      if (wk[1]?.includes("다음")) {
        diff = diff <= 0 ? diff + 7 : diff + 7
        // Next calendar week Monday-Sunday adjustment when current day is later in week
        const daysToNextMon = currDay === 0 ? 1 : 8 - currDay
        const offsetFromMon = wantDay === 0 ? 6 : wantDay - 1
        diff = daysToNextMon + offsetFromMon
      } else if (diff <= 0) {
        diff += 7
      }
      target.setDate(target.getDate() + diff)
      hasDate = true
      matchedParts.push(wk[0].trim())
    }
  }

  // 3. Time parsing: "오후 3시 30분", "오전 10시 반", "저녁 7시", "15:30", "14시"
  const koTime = text.match(
    /(오전|오후|아침|점심|저녁|밤|새벽)?\s*(\d{1,2})\s*시(?:\s*(?:(\d{1,2})\s*분|(반)))?/,
  )
  const colonTime = text.match(/(오전|오후|am|pm)?\s*\b([01]?\d|2[0-3]):([0-5]\d)\s*(am|pm)?/i)

  if (koTime) {
    const period = koTime[1] ?? ""
    let hour = Number(koTime[2])
    const minute = koTime[4] ? 30 : koTime[3] ? Number(koTime[3]) : 0
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if ((period === "오후" || period === "저녁" || period === "밤") && hour < 12) hour += 12
      else if (period === "점심" && hour >= 1 && hour <= 5) hour += 12
      else if ((period === "오전" || period === "새벽") && hour === 12) hour = 0
      target.setHours(hour, minute, 0, 0)
      hasTime = true
      matchedParts.push(koTime[0].trim())
    }
  } else if (colonTime) {
    const pre = (colonTime[1] ?? "").toLowerCase()
    const post = (colonTime[4] ?? "").toLowerCase()
    let hour = Number(colonTime[2])
    const minute = Number(colonTime[3])
    if ((pre === "오후" || pre === "pm" || post === "pm") && hour < 12) hour += 12
    if ((pre === "오전" || pre === "am" || post === "am") && hour === 12) hour = 0
    target.setHours(hour, minute, 0, 0)
    hasTime = true
    matchedParts.push(colonTime[0].trim())
  }

  if (!hasDate && !hasTime) return null
  if (hasDate && !hasTime) {
    // Default daytime slot when only date is mentioned.
    target.setHours(9, 0, 0, 0)
  } else if (!hasDate && hasTime) {
    // If time already passed today, schedule for tomorrow.
    if (target.getTime() <= nowMs) target.setDate(target.getDate() + 1)
  }
  return { timestamp: Math.floor(target.getTime() / 1000), matchedText: matchedParts.join(" ") }
}

const AGENT_MENTIONS: [RegExp, ExternalAgentId][] = [
  [/@(?:피클|pickle)(?=\s|$|[,.:;!?])|피클(?:로|에게|에서)/i, "pickle"],
  [/@(?:버드|bird|naver[-_]?bird)(?=\s|$|[,.:;!?])|네이버\s*버드/i, "naver_bird"],
  [/@(?:뮤즈|muse|meta[-_]?muse)(?=\s|$|[,.:;!?])|메타\s*뮤즈/i, "meta_muse"],
  [/@(?:에이닷올|adot)(?=\s|$|[,.:;!?])|에이닷올/i, "adot_all"],
  [/@(?:톡톡박사|toktok)(?=\s|$|[,.:;!?])|톡톡박사/i, "toktok_baksa"],
  [/@(?:이음큐브|ieum)(?=\s|$|[,.:;!?])|이음큐브/i, "ieum_cube"],
  [/@(?:dots|닷츠|openai[-_]?dots)(?=\s|$|[,.:;!?])|openai\s*dots/i, "openai_dots"],
  [/@(?:duet|듀엣|claude[-_]?duet)(?=\s|$|[,.:;!?])|claude\s*duet|클로드\s*듀엣/i, "claude_duet"],
  [/@(?:gemini[-_]?tasks?|제미나이(?:\s*에이전트)?)(?=\s|$|[,.:;!?])|제미나이\s*에이전트/i, "gemini_tasks"],
  [/@(?:grok(?:[-_]?bot)?|그록봇)(?=\s|$|[,.:;!?])|grok\s*bot/i, "grok_bot"],
  [/@(?:autopilot|오토파일럿|copilot(?:[-_]?autopilot)?)(?=\s|$|[,.:;!?])|copilot\s*autopilot/i, "copilot_autopilot"],
  [/@(?:cue|큐|manus)(?=\s|$|[,.:;!?])|manus\s*cue/i, "manus_cue"],
  [/@(?:openclaw|오픈클로)(?=\s|$|[,.:;!?])|openclaw|오픈클로/i, "openclaw"],
  [/@(?:noa|노아)(?=\s|$|[,.:;!?])/i, "noa"],
  [/@(?:sidekick|사이드킥)(?=\s|$|[,.:;!?])|sidekick\s*pro/i, "sidekick_pro"],
  [/@(?:twinly|트윈리)(?=\s|$|[,.:;!?])|twinly/i, "twinly"],
]

const CODING_OR_AI_PATTERN =
  /(?:코드|버그|리팩터|리팩토링|테스트|커밋|브랜치|PR|빌드|배포|수정해|고쳐|구현|개발|분석해|요약해|정리해|작성해|번역|설계|리뷰|파일|폴더|함수|클래스|에러|오류|스크립트|문서|보고서|기획|비교해|설명해|\b(?:code|fix|debug|refactor|implement|test|build|review|summarize|explain|write|draft)\b)/i

const CALENDAR_WRITE_PATTERN =
  /(?:일정\s*(?:잡아|등록|추가|생성|세팅|설정|넣어|바꿔|변경)|미팅\s*(?:잡아|예약|등록)|회의\s*(?:잡아|예약|등록)|약속\s*(?:잡아|등록)|캘린더에\s*(?:추가|등록|넣어)|알람\s*(?:맞춰|설정|등록)|알림\s*(?:설정|등록|맞춰)|리마인더|remind\s+me|schedule\s+(?:a|an|the)?\s*(?:meeting|call|event))/i

const CALENDAR_READ_PATTERN =
  /(?:(?:오늘|내일|이번\s*주|다음\s*주|다가오는)?\s*(?:일정|캘린더|스케줄|약속|할\s*일|브리핑).*(?:알려|확인|보여|뭐\s*있|어떻게|조회)|what'?s\s+on\s+my\s+calendar|check\s+(?:my\s+)?(?:calendar|schedule))/i

const EMAIL_PATTERN =
  /(?:이메일|메일|email|e-mail).*(?:보내|발송|전송|답장|회신|전달|작성해\s*보내|send|reply|forward)|(?:send|reply|forward)\s+(?:an?\s+)?email/i

const CALL_RESERVATION_PATTERN =
  /(?:전화\s*(?:걸어|해줘|해서|예약|문의)|식당\s*예약|병원\s*예약|호텔\s*예약|숙소\s*예약|미용실\s*예약|예약\s*(?:해줘|잡아|진행|부탁)|주문\s*(?:해줘|넣어)|결제\s*(?:해줘|진행)|배달\s*시켜|book\s+(?:a\s+)?(?:table|restaurant|appointment|hotel)|call\s+to\s+book)/i

const PAYMENT_PATTERN = /(?:결제|송금|이체|계좌|카드\s*결제|구매\s*확정|납부|pay\s+|purchase|checkout)/i

const NAVER_PATTERN = /(?:네이버|naver|스마트스토어|네이버페이|플레이스|지도에서\s*찾)/i

const PUBLIC_WELFARE_PATTERN =
  /(?:모두의\s*AI|복지|지원금|청약|민원|정부\s*24|주민센터|보조금|연말정산|국세청|건강보험|실업급여)/i

const MONITOR_24_7_PATTERN =
  /(?:24시간|상시\s*모니터|계속\s*지켜|가격\s*(?:떨어지면|내려가면|추적)|매일\s*아침|주기적으로\s*확인|밤새\s*확인|백그라운드에서|monitor\s+24\/7|keep\s+tracking)/i

function pickLifestyleOrExternalAgent(
  prompt: string,
  explicit: ExternalAgentId | undefined,
  category: IntentCategory,
  config: AssistantConfig,
): ExternalAgentId | undefined {
  if (explicit) return explicit
  if (PUBLIC_WELFARE_PATTERN.test(prompt)) return config.defaultKoreanPublicAgent
  if (NAVER_PATTERN.test(prompt)) return "naver_bird"
  if (/인스타|instagram|메타|올리브영|sns/i.test(prompt)) return "meta_muse"
  if (/zoom|google\s*meet|회의\s*참여|리셉션/i.test(prompt)) return "sidekick_pro"
  if (/pc\s*앱|화면\s*조작|마우스|클릭해서|엑셀\s*열어|데스크톱\s*앱/i.test(prompt)) return "twinly"
  if (/텔레그램|왓츠앱|스마트홈|셀프호스팅|홈서버/i.test(prompt)) return "openclaw"
  if (/teams|outlook|m365|쉐어포인트|sharepoint|onedrive/i.test(prompt)) return "copilot_autopilot"
  if (/gmail|구글\s*캘린더|구글\s*드라이브/i.test(prompt)) return "gemini_tasks"
  if (category === "call_reservation") return "pickle"
  if (category === "research_monitor") {
    return config.openClawUrl?.trim() ? "openclaw" : "openai_dots"
  }
  if (category === "email") {
    if (config.agentEmails?.sidekick_pro) return "sidekick_pro"
    if (config.agentEmails?.manus_cue) return "manus_cue"
    return undefined
  }
  return undefined
}

function resolveChannel(
  category: IntentCategory,
  agentId: ExternalAgentId | undefined,
  config: AssistantConfig,
): DelegationChannel {
  if (category === "calendar") return "calendar"
  if (category === "email" && !agentId) return "email"
  if (agentId) {
    if (config.agentWebhooks?.[agentId]) return "webhook"
    if (config.agentEmails?.[agentId]) return "email"
    return EXTERNAL_AGENTS[agentId].channel
  }
  return "mcp_hub"
}

function extractEmailRecipient(text: string): string | undefined {
  return text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0]
}

function extractCompactTitle(prompt: string, prefix: string): string {
  const cleaned = clean(prompt.replace(/@[a-zA-Z0-9가-힣_-]+/g, "").replace(/\s+/g, " ").trim())
  const base = cleaned.slice(0, 48)
  return base ? `${prefix}: ${base}` : prefix
}

export function extractPersonalFactsLocal(
  text: string,
  sessionId?: string,
): Omit<PersonalFact, "id" | "updatedAt">[] {
  if (!text || containsSensitiveSecret(text)) return []
  const facts: Omit<PersonalFact, "id" | "updatedAt">[] = []
  const seen = new Set<string>()
  const add = (category: PersonalFact["category"], key: string, value: string) => {
    const k = clean(key).slice(0, 60)
    const v = clean(redact(value)).slice(0, 240)
    if (!k || !v || containsSensitiveSecret(v)) return
    const sig = `${category}:${k.toLowerCase()}:${v.toLowerCase()}`
    if (seen.has(sig)) return
    seen.add(sig)
    facts.push({ category, key: k, value: v, sourceSessionId: sessionId })
  }

  // 1. Contacts: "김 팀장님(kim@corp.com)" or "kim@corp.com (김 팀장)"
  for (const m of text.matchAll(
    /([가-힣A-Za-z0-9_ ]{2,20})\s*\(([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\)/g,
  )) {
    add("contact", m[1].trim(), m[2].trim())
  }
  for (const m of text.matchAll(
    /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\s*\(([가-힣A-Za-z0-9_ ]{2,20})\)/g,
  )) {
    add("contact", m[2].trim(), m[1].trim())
  }

  // 2. Explicit Preferences / Rules: "앞으로 항상 ~", "나는 ~ 선호해", "기억해둬 ~"
  const prefMatches = [
    ...text.matchAll(/(?:앞으로\s*(?:항상|무조건)?|기억해\s*(?:둬|줘)|선호(?:해|함|합니다)[:：]?)\s*([^.!?\n]{4,140})/gi),
  ]
  for (const m of prefMatches) {
    add("preference", "개인 선호·규칙", m[1].trim())
  }

  // 3. Actionable TODOs / Deadlines: "~까지 ~해야 해/끝내야"
  const todoMatches = [
    ...text.matchAll(/([^.!?\n]{4,120}(?:까지\s+[^.!?\n]{2,60}(?:해야|끝내야|제출|마감|완료)|잊지\s*말고\s+[^.!?\n]{2,80}))/gi),
  ]
  for (const m of todoMatches) {
    add("todo", "대화에서 추출된 할 일", m[1].trim())
  }

  return facts.slice(0, 4)
}

export function classifyAndExtract(
  rawPrompt: string,
  config: AssistantConfig,
  nowMs = Date.now(),
  sessionId?: string,
): TriageProposal {
  const prompt = clean(rawPrompt.trim())
  let explicitAgent: ExternalAgentId | undefined
  for (const [pattern, id] of AGENT_MENTIONS) {
    if (pattern.test(prompt)) {
      explicitAgent = id
      break
    }
  }

  const categories: IntentCategory[] = []
  const pushCat = (c: IntentCategory) => {
    if (!categories.includes(c)) categories.push(c)
  }

  const isCalendarReadOnly = CALENDAR_READ_PATTERN.test(prompt) && !CALENDAR_WRITE_PATTERN.test(prompt)
  const hasCalendarWrite = CALENDAR_WRITE_PATTERN.test(prompt)
  const hasEmail = EMAIL_PATTERN.test(prompt)
  const hasCallReservation = CALL_RESERVATION_PATTERN.test(prompt)
  const hasPublicOrLife = PUBLIC_WELFARE_PATTERN.test(prompt) || NAVER_PATTERN.test(prompt)
  const hasMonitor = MONITOR_24_7_PATTERN.test(prompt)
  const hasCoding = CODING_OR_AI_PATTERN.test(prompt)
  const hasPayment = PAYMENT_PATTERN.test(prompt)

  if (hasCoding) pushCat("coding")
  if (hasCalendarWrite || isCalendarReadOnly) pushCat("calendar")
  if (hasEmail) pushCat("email")
  if (hasCallReservation) pushCat("call_reservation")
  if ((hasPublicOrLife || hasPayment) && !hasCallReservation) pushCat("life_errand")
  if (hasMonitor) pushCat("research_monitor")
  if (explicitAgent && categories.length === 0) pushCat("life_errand")
  if (categories.length === 0) pushCat("general")

  const externalCategories = categories.filter((c) => c !== "coding" && c !== "general")
  const hasAiWork =
    hasCoding ||
    categories.includes("general") ||
    (isCalendarReadOnly && externalCategories.length === 1) ||
    (!explicitAgent && externalCategories.length === 0)

  const parsedTime = parseNaturalDateTime(prompt, nowMs)
  const emailTo = extractEmailRecipient(prompt)
  const delegations: Omit<DelegationItem, "id" | "createdAt" | "updatedAt">[] = []
  const nowSec = Math.floor(nowMs / 1000)
  const followUpAt = nowSec + Math.max(1, config.followUpHours || 12) * 3600
  const chainAfterAi = Boolean(config.autoChainAfterAi && hasCoding && externalCategories.length > 0)

  // 1. Calendar write delegation
  if (hasCalendarWrite) {
    const startAt = parsedTime?.timestamp ?? nowSec + 3600
    delegations.push({
      sessionId,
      title: extractCompactTitle(prompt, "일정 등록"),
      instruction: prompt,
      category: "calendar",
      channel: "calendar",
      approvalLevel: "L2_approve",
      status: config.approvalPolicy === "max_auto" ? "queued" : "pending_approval",
      payload: {
        scheduledAt: startAt,
        followUpAt,
        ...(chainAfterAi ? { chainAfterAi: true } : {}),
      },
    })
  }

  // 2. Email delegation
  if (hasEmail) {
    const emailAgent = pickLifestyleOrExternalAgent(prompt, explicitAgent, "email", config)
    const channel = resolveChannel("email", emailAgent, config)
    delegations.push({
      sessionId,
      title: emailTo ? `이메일 발송 (${emailTo})` : extractCompactTitle(prompt, "이메일 발송"),
      instruction: prompt,
      category: "email",
      targetAgent: emailAgent,
      channel,
      approvalLevel: "L2_approve",
      status: config.approvalPolicy === "max_auto" && !chainAfterAi ? "queued" : "pending_approval",
      payload: {
        ...(emailTo ? { emailTo } : {}),
        emailSubject: extractCompactTitle(prompt, "Agentrick 안내").slice(0, 80),
        followUpAt,
        ...(emailAgent ? { officialUrl: EXTERNAL_AGENTS[emailAgent].officialUrl } : {}),
        ...(chainAfterAi ? { chainAfterAi: true } : {}),
      },
    })
  }

  // 3. Call / Reservation / Korean Lifestyle / 24/7 Monitoring / Payment L3 / Explicit @agent delegation
  const needsExternalAgent =
    hasCallReservation ||
    hasPublicOrLife ||
    hasPayment ||
    hasMonitor ||
    (!!explicitAgent && !hasEmail && !hasCalendarWrite)

  if (needsExternalAgent) {
    const cat: IntentCategory = hasCallReservation
      ? "call_reservation"
      : hasMonitor
        ? "research_monitor"
        : "life_errand"
    const agentId = pickLifestyleOrExternalAgent(prompt, explicitAgent, cat, config)
    const channel = hasPayment && !agentId ? "desktop_handoff" : resolveChannel(cat, agentId, config)
    const approvalLevel: ApprovalLevel = hasPayment ? "L3_handoff" : "L2_approve"
    const agentName = agentId ? EXTERNAL_AGENTS[agentId].name : hasPayment ? "결제·송금 직접 확인" : "24시간 에이전트"
    delegations.push({
      sessionId,
      title: extractCompactTitle(prompt, agentName),
      instruction: prompt,
      category: cat,
      targetAgent: agentId,
      channel,
      approvalLevel,
      status:
        config.approvalPolicy === "max_auto" && approvalLevel !== "L3_handoff" && !chainAfterAi
          ? "queued"
          : "pending_approval",
      payload: {
        ...(parsedTime ? { scheduledAt: parsedTime.timestamp } : {}),
        followUpAt,
        ...(agentId ? { officialUrl: EXTERNAL_AGENTS[agentId].officialUrl } : {}),
        ...(chainAfterAi ? { chainAfterAi: true } : {}),
      },
    })
  }

  const facts = config.autoExtractMemory ? extractPersonalFactsLocal(prompt, sessionId) : []
  const suggestedAgent = delegations.find((d) => d.targetAgent)?.targetAgent ?? explicitAgent
  const primaryCategory = categories[0]
  const summaryParts: string[] = []
  if (isCalendarReadOnly) summaryParts.push("일정 즉시 조회(L1)")
  if (hasAiWork && hasCoding) summaryParts.push("AI 작업 실행")
  for (const d of delegations) {
    const badge = d.targetAgent ? EXTERNAL_AGENTS[d.targetAgent].name : d.category === "calendar" ? "내장 캘린더" : "이메일"
    summaryParts.push(
      `${badge}${d.payload?.chainAfterAi ? " (AI 완료 후 자동 연동)" : d.approvalLevel === "L3_handoff" ? " (공식 앱 직접 확인)" : " (승인 대기)"}`,
    )
  }
  if (facts.length) summaryParts.push(`개인 정보 ${facts.length}건 자동 정리`)

  return {
    categories,
    primaryCategory,
    hasAiWork,
    isCalendarReadOnly,
    suggestedAgent,
    delegations,
    facts,
    summary: summaryParts.join(" · ") || "일반 AI 대화",
  }
}

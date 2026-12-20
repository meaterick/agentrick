# Agentrick

Windows 10/11 x64용 한국어 데스크톱 앱입니다. Electron, React, TypeScript를 사용합니다. 대화와 워크플로 실행 내역은 PC의 SQLite에 보관합니다. 처음 열면 빈 로컬 세션으로 시작합니다. 모의 프로필과 내장 예제는 인터넷과 계정 없이 실행할 수 있습니다.

## Windows 설치 및 실행

1. [최신 릴리스](https://github.com/meaterick/agentrick/releases/latest)의 **Assets**에서 `Agentrick-Setup-버전.exe`를 내려받아 실행합니다. 설치 파일에는 Electron과 Windows x64용 공식 Codex CLI가 포함됩니다. Windows에서 확인되지 않은 게시자 경고가 표시될 수 있습니다.
2. 시작 메뉴 또는 바탕 화면에서 **Agentrick**을 실행합니다. 기존 설치자는 **업데이트 → 업데이트 확인 → 설치 및 재시작**으로 업데이트할 수 있습니다.
3. 바로 시험하려면 **작업 파일 읽기**를 누른 다음 **Enter**를 누릅니다. Mock은 요청, 이전 문맥과 선택 파일의 내용을 정해진 형식으로 출력합니다.

기존 Python 앱을 종료한 뒤 새 앱을 시작하세요. 기존 기본 경로인 `%LOCALAPPDATA%\agentrick`의 `agentrick.sqlite3`과 작업 폴더를 그대로 사용합니다. 기존 앱의 `.worker.lock` 파일이 있으면 최초 실행 시 `before-typescript.sqlite3` 백업을 만듭니다. 별도 데이터 폴더는 `--data "D:\AgentrickData"`로 지정합니다.

## 모든 AI를 앱 안에서 직접 사용하는 통합 워크벤치

Claude Code, Codex(GPT), Antigravity(Gemini), Command Code(DeepSeek) 계정을 연결하면 **외부 브라우저 창을 오가지 않고 Agentrick 안에서 모든 채팅·코드 편집·도구 실행·파일 탐색·Git Diff·워크플로**를 완결할 수 있습니다.

1. 홈 화면의 **4대 AI 바로 연결 버튼** 또는 `/auto`, **계정 및 클라우드**를 엽니다.
2. **4대 AI 원클릭 허브**에서 필요한 공식 CLI를 1클릭 설치하고 **원클릭 로그인**을 누르면 현재 사용 중인 브라우저 새 탭에서 안전하게 로그인됩니다.
3. 계정이 연결되면 채팅 입력창의 **통합 AI 선택기**에서 **자동 전환(한도 소진 시 다음 AI로 자동 인계)** 또는 **특정 AI(Claude · Codex · Gemini · Command Code) 직접 사용**을 언제든지 즉시 전환할 수 있습니다.
4. 대화 도중 다른 AI로 바꾸거나 한도가 소진되어 자동 전환될 때도 이전 대화 문맥과 프로젝트 변경 상태가 그대로 이어집니다.

| 서비스 | 앱 안에서 바로 사용할 수 있는 기능 | 구독과 추가 과금 확인 |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/app-server) | 앱 내 직접 대화·코딩, **통합 자동 전환**, Workspace Write·실시간 웹 검색·Effort, 잔여량 조회, [Codex Cloud](https://developers.openai.com/codex/cloud) 제출 | 개인 Plus·Pro 포함량 사용 가능, 추가 크레딧 0, 자동 충전 해제 확인 시 앱 내 실행 및 자동 전환 활성화 |
| [Claude Code](https://code.claude.com/docs/en/cli-reference) | 앱 내 직접 대화·코딩, 도구·MCP·Skills·Hooks·**Remote Control(Connect)**, **통합 자동 전환** | 공식 `claude` CLI의 구독 로그인(`claude.ai`)을 그대로 사용하며 overage 전환 시 자동 차단. Settings → Usage에서 추가 크레딧 해제 확인 |
| [Gemini / Antigravity](https://antigravity.google/docs/cli/headless/) | 앱 내 직접 대화·코딩, 공식 **Antigravity CLI(`agy`)** 사용량 조회·Remote Control·도구 실행, Gemini CLI(`gemini`) 폴백, **통합 자동 전환** | 설치된 `agy`(권장) 또는 `gemini` CLI를 앱 내 직접 실행과 자동 전환 풀에 연동 |
| [Command Code / DeepSeek](https://commandcode.ai/docs/headless) | 앱 내 직접 대화·코딩, 공식 **로컬 CLI(`cmd` / Windows는 `cmdc`)** 도구·파일 편집, **통합 자동 전환** | 로컬 CLI의 무료·구독 티어만 사용하며, 시간당 $0.10가 차감되는 Command Code Cloud 실행은 계속 차단 |

### 앱 안에서 완결되는 코딩·채팅 환경

- **통합 AI 선택기 & 4대 AI 직접 사용**: 입력창에서 **자동 전환**과 개별 연결 AI(**Claude Code / Codex / Gemini / Command Code**)를 자유롭게 전환하며 모두 동일한 전체 코딩 에이전트(실제 프로젝트 폴더 `cwd`, 실행 모드, 추론 강도, 실시간 파일 Diff)로 실행합니다. 특정 AI를 직접 선택한 상태에서도 한도가 소진되면 연동된 다음 AI로 자동 폴백합니다.
- **리치 Markdown 채팅 · 코드 복사 · 작업 과정 타임라인 · 실시간 파일 Diff**: AI 응답을 제목·표·리스트·인용·언어별 코드 블록(1클릭 복사)으로 렌더링하고, 도구 실행 단계를 접이식 **작업 과정 타임라인**으로 묶어 보여 주며, 매 턴이 끝나면 실제로 수정·생성된 프로젝트 파일의 `+추가 / -삭제` Diff 카드를 채팅창에 바로 표시합니다.
- **내장 작업 공간 사이드 패널 (`작업 공간` / `/workspace`)**:
  - **파일 탭**: 승인된 프로젝트 폴더의 파일을 검색·탐색하고 줄 번호가 붙은 내장 뷰어로 코드를 바로 확인하며, `@` 버튼으로 프롬프트에 파일 경로를 즉시 언급할 수 있습니다.
  - **변경 탭**: 현재 Git 브랜치와 수정·추가·삭제된 파일의 실시간 빨강/초록 Diff를 턴 종료마다 자동 갱신해 보여 줍니다.
  - **AI 탭**: 연결된 4대 AI의 실시간 잔여 한도(%)를 보고 클릭 한 번으로 활성 AI를 바꾸거나 자동 전환을 켤 수 있습니다.
- **일반 CLI와 동일한 1:1 사용량 소비 (오버헤드 0)**: 일반 턴과 같은 계정의 후속 턴에서는 추가 시스템 프롬프트·래퍼·파일 덤프·별도 요약 LLM 호출 없이 **입력한 프롬프트를 그대로 전달**하고 각 CLI의 네이티브 세션 재개(`--resume`, `--conversation`, `thread/resume`)와 프롬프트 캐시를 그대로 유지합니다. 응답 하단에서 실제 토큰·캐시율과 `추가 오버헤드 0`을 확인할 수 있습니다.
- **네이티브 코딩 에이전트 기능 그대로 적용**: 선택한 실제 프로젝트 폴더(`cwd`)에서 실행하며, 실행 모드(`/mode`: 자동·편집 허용·계획/읽기 전용·전체 허용·텍스트만), 추론 강도(`--effort`), 모델 지정, PC에 설정된 MCP 서버·Skills·Hooks·`CLAUDE.md`·`AGENTS.md`·`GEMINI.md`, Codex 실시간 웹 검색, **Claude / Antigravity Remote Control(`/connect`)**, **네이티브 CLI 터미널 열기(`/terminal`)**를 모두 사용할 수 있습니다. 읽기 전용 폴더에서는 자동으로 `계획·읽기 전용` 모드로 제한됩니다.
- **실제 AI 워크플로 실행**: AI 세션(자동 전환 또는 특정 AI 직접 연결)에서도 **워크플로 실행**을 누르면 별도 모의 프로필로 고정되지 않은 에이전트 노드가 현재 연결된 실제 AI로 실행됩니다.
- **자동 감지·원클릭 연결 허브·백그라운드 동기화**: 앱을 시작하면 PC에 로그인된 Claude, Antigravity(`agy`), Command Code, Codex 계정을 자동으로 감지·동기화하고 5분 주기로 사용량을 최신화합니다. **환경 설정 (`Ctrl + ,` / `/settings`)**에서 자동화·실행 모드·모델·작업 폴더·테마를 GUI로 간편하게 조절합니다.
- **우선순위 전환 · 전체 소진 시 자동 재개 · 과금·보안 가드**: 사용량이 소진되면 SQLite 쿨다운에 갱신 시각(`resetsAt`)을 기록하고 전환 시점에만 로컬(0 토큰) 문맥·`git diff --stat`·부분 응답을 민감 정보 마스킹 후 다음 AI로 인계하며 Windows 데스크톱 알림을 보냅니다. 모든 계정이 소진되면 가장 빠른 갱신 시각까지 대기(`waiting`) 후 자동으로 재개합니다. Agentrick은 OAuth 토큰이나 API 키를 읽거나 저장하지 않으며 `.env` 등 민감 파일과 자격 증명 패턴을 항상 보호·마스킹합니다.

### 보조 기능: 원격 클라우드 제출 및 공식 웹 링크

**Codex 직접 연결**에서는 입력창의 구름 아이콘을 눌러 공식 Codex Cloud 환경에 원격 작업을 제출해 PC를 끈 뒤에도 실행할 수 있습니다. 로컬 CLI를 설치하지 않은 환경에서는 계정 상세 화면의 보조 버튼(**공식 클라우드 선택**)으로 기존 공식 웹 작업 링크를 연결해 요청을 복사·전송할 수도 있습니다.

## 세션

- **Enter**로 전송하고 **Shift + Enter**로 줄을 바꿉니다. **Esc** 또는 중지 버튼으로 실행을 중지합니다. 빈 입력창에서 ↑와 ↓로 이전 요청을 살펴봅니다.
- `/`를 누른 뒤 방향키와 **Tab**으로 명령을 완성합니다. `/login`, `/auto`, `/workspace`, `/settings`, `/mode`, `/connect`, `/terminal`, `/usage`, `/model`, `/resume`, `/new`, `/clear`, `/workflow`, `/help`를 지원합니다. **Ctrl + N**은 새 세션, **Ctrl + K**는 세션 검색, **Ctrl + ,**는 환경 설정입니다.
- 입력창의 폴더 이름을 눌러 프로젝트를 등록하고 읽기 전용 또는 읽기 및 쓰기 권한을 1클릭으로 전환합니다. 시각적 파일 검색·체크리스트에서 작업 파일을 최대 16개까지 고를 수 있습니다. 기본 폴더는 `%LOCALAPPDATA%\agentrick\project`입니다.
- 오프라인 시험이 필요할 때는 **로컬 PC로 전환** 후 빈 세션의 **모델 인계 예제**나 **작업 파일 읽기**로 Mock 동작을 확인할 수 있습니다.
- **실행 기록**에서 로그, 입력값, 결과, 실행 ID와 노드별 시도를 확인합니다. `--slots 1`을 지정하면 동시 실행 슬롯을 한 개로 제한합니다.

### 워크플로

**워크플로 실행**에서 기본 예제의 `expected` 입력값을 `ready`로 설정하면 `success.txt`가 만들어집니다. `absent`를 입력하면 실패 분기에서 `failure.txt`를 만듭니다. 테스트 노드는 입력 텍스트에 지정한 문자열이 포함되는지 검사합니다.

왼쪽 **워크플로**에서 예제를 복제하고 노드를 끌어 배치합니다. 노드 사이의 포트를 끌어 실행 순서를 연결합니다. 조건 노드의 위쪽은 성공, 아래쪽은 실패입니다. 각 노드 설정에서 입력을 직접 작성하거나 선행 노드의 출력과 연결합니다. **Ctrl + D**로 선택 노드를 복제하고, **Ctrl + Z / Ctrl + Y**로 편집을 취소하거나 다시 적용합니다. **Ctrl + S**로 저장합니다.

내보낸 JSON에는 노드, 배치, 연결, 입력과 폴더 별칭이 들어갑니다. 가져온 뒤 **워크플로 → 승인한 폴더 연결**에서 별칭을 다시 연결하세요. 파일 경로의 링크, 정션, 상위 폴더 이탈 및 알려진 자격 정보 패턴을 검사합니다. 민감한 내용은 입력과 예제 파일에서 제외하세요.

### 업데이트

왼쪽 아래 **업데이트 → 업데이트 확인**에서 GitHub Releases의 최신 정식 버전을 확인합니다. 새 버전이 있으면 **설치 및 재시작**을 선택합니다. 설치 전 작업 중인 편집을 저장하세요. 설치기는 배포 경로, 파일 크기와 GitHub에서 제공한 SHA-256을 검증한 뒤 시작합니다. Windows 설치 버전에서 사용할 수 있습니다.

## 개발 및 빌드

개발 환경은 Node.js 24와 npm을 사용합니다. Windows PowerShell에서 저장소 폴더를 열고 실행합니다.

```powershell
npm ci
npm run check
npm test
npm start
```

`npm run test:desktop`은 화면이 있는 환경에서 Electron을 실행해 입력과 중지, 재시작, 그래프 편집·실행, diff와 모델 인계 화면을 검증합니다. 개발용 Electron 바이너리는 최초 실행 시 다운로드됩니다. 일반 자동 테스트는 의존성 설치 후 계정과 인터넷 없이 실행됩니다.

```powershell
npm run dist:win
```

빌드 결과는 `release\Agentrick-Setup-1.5.0.exe`와 `release\win-unpacked\Agentrick.exe`입니다. Windows CI는 설치기를 실행하고 설치된 앱에서 화면 테스트를 수행합니다. 배포 시 `package.json`과 잠금 파일의 버전을 올리고 일치하는 `vX.Y.Z` 태그를 푸시하면 Windows 검증을 거친 설치기가 GitHub Releases에 게시됩니다.

자동 테스트는 공식 CLI의 비로그인 상태와 로그인 시작·취소를 실제로 확인합니다. 로그인 완료 뒤의 잔여량 조회, 메시지 스트리밍, 스레드 재개 및 클라우드 제출은 모의 응답으로 검증합니다. 실제 공급자 계정과 결제는 자동 테스트에서 사용하지 않습니다.

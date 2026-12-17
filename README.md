# Agentrick

Windows 10/11 x64에서 사용하는 한국어 데스크톱 앱입니다. Electron, React, TypeScript를 사용하며 세션과 워크플로 실행은 내장 SQLite에 기록합니다. 시작 화면과 모의 프로필, 내장 예제는 오프라인에서 동작합니다. 기본 프로필은 요청과 이전 문맥, 선택한 파일 내용을 정해진 형식으로 보여 줍니다. 현재 연결된 실제 AI 모델은 없습니다.

## Windows 설치 및 실행

1. [Desktop verification](https://github.com/meaterick/agentrick/actions/workflows/desktop.yml)에서 성공한 TypeScript 빌드의 **Agentrick-Windows-x64** 압축 파일을 받습니다. Actions 다운로드에는 GitHub 로그인이 필요합니다. [Releases](https://github.com/meaterick/agentrick/releases)에 정식 버전이 게시된 경우 설치 파일을 바로 받을 수 있습니다.
2. 압축을 풀고 **Agentrick-Setup-1.0.0.exe**를 실행합니다. 설치 파일에 앱 실행 환경이 포함되어 Python이나 Node.js를 별도로 설치할 필요가 없습니다. 코드 서명 인증서가 없는 빌드는 Windows에서 게시자 경고가 표시될 수 있습니다.
3. 시작 메뉴 또는 바탕 화면에서 **Agentrick**을 실행합니다. 삭제할 때는 Windows 설정의 **설치된 앱**에서 Agentrick을 선택합니다.

기존 Python 앱을 종료한 뒤 새 앱을 시작하세요. 기존 기본 경로인 `%LOCALAPPDATA%\agentrick`의 `agentrick.sqlite3`과 작업 폴더를 그대로 사용합니다. 기존 앱의 `.worker.lock` 파일이 있으면 최초 실행 시 `before-typescript.sqlite3` 백업을 만듭니다. 별도 데이터 폴더는 `--data "D:\AgentrickData"`로 지정합니다.

### 세션

- 아래쪽 입력창에서 **Enter**로 요청을 보냅니다. **Shift + Enter**로 줄을 바꿉니다. 응답 중에는 전송 버튼이 중지 버튼으로 바뀝니다. **Ctrl + N**은 새 세션, **Ctrl + K**는 세션 검색입니다.
- 입력창의 폴더 이름을 눌러 프로젝트를 등록하고 읽기 전용 또는 읽기 및 쓰기를 승인합니다. 작업 파일에는 폴더 기준 상대 경로를 한 줄에 하나씩 최대 16개까지 지정합니다. 기존 하위 폴더의 UTF-8 텍스트 파일을 파일당 256 KiB까지 지원합니다. 기본 폴더는 `%LOCALAPPDATA%\agentrick\project`입니다.
- 빈 세션의 **모델 인계 예제**를 선택하고 요청을 전송합니다. Mock A가 `sample.txt`를 수정하고 새 파일을 만든 뒤 한도가 소진됩니다. 같은 그룹의 A2를 건너뛰고 Mock B가 작업을 이어받습니다. 대화에서 변경 파일을 눌러 diff를 확인합니다. 앱을 종료했다가 다시 열고 `인계한 작업 파일을 보여 줘.`라고 입력하면 Mock B가 두 파일을 읽어 보여 줍니다.
- **실행 기록**에서 로그, 입력값, 결과, 실행 ID와 노드별 시도를 확인합니다. 일시정지는 실행 중인 노드가 끝나면 적용됩니다. 중단된 쓰기는 결과를 확인한 다음 완료 처리하거나 재시도를 준비하고 실행을 재개합니다. `--slots 1`을 지정하면 동시 실행 슬롯을 한 개로 제한합니다.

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

빌드 결과는 `release\Agentrick-Setup-1.0.0.exe`와 `release\win-unpacked\Agentrick.exe`입니다. Windows CI는 설치기를 실행하고 설치된 앱에 대해 화면 테스트를 수행합니다. 새 버전 배포 시 `package.json`과 잠금 파일의 버전을 올리고 일치하는 `vX.Y.Z` 태그를 푸시하면 Windows 검증을 거친 설치기가 GitHub Releases에 게시됩니다.

## PC를 끈 뒤에도 실행

독립적으로 가동되는 Linux 호스트에 Node.js 24를 설치합니다. 빌드의 **Agentrick-Worker** 압축 파일에 든 `worker.cjs`를 `~/agentrick/dist/worker.cjs`에 배치하거나 저장소에서 `npm ci`와 `npm run build`를 실행합니다. 워커는 해당 호스트의 SQLite와 작업 폴더를 사용합니다. 원격에서 작업할 파일은 호스트에 미리 배치합니다.

```bash
cd ~/agentrick
mkdir -p ~/.config/agentrick ~/.config/systemd/user
chmod 700 ~/.config/agentrick
node dist/worker.cjs init-token ~/.config/agentrick/worker.token
install -m 644 deploy/agentrick.service ~/.config/systemd/user/agentrick.service
systemctl --user daemon-reload
systemctl --user enable --now agentrick.service
```

서비스 파일의 `/usr/bin/node`를 실제 설치 경로에 맞춥니다. 호스트 관리자는 `loginctl enable-linger <사용자명>`으로 로그아웃 후에도 사용자 서비스를 유지할 수 있습니다. 새 프로젝트 등록은 서비스를 중지한 상태에서 실행합니다. 읽기 전용은 `--write`를 생략합니다.

```bash
node dist/worker.cjs approve --data ~/.local/share/agentrick-worker --write MyProject /path/to/project
```

Windows에서 SSH 터널을 열고 앱의 **로컬 PC** 메뉴에서 워커에 연결합니다.

```powershell
ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 user@cloud-host
```

토큰은 Windows에서 Electron safeStorage로 암호화해 저장합니다. 기존 Python 앱의 워커 토큰은 처음 연결할 때 다시 입력하세요. **클라우드 워커**로 연결된 상태에서 작업을 시작합니다. PC가 꺼진 동안 원격 워커가 실행하고 재연결하면 세션과 결과를 다시 열 수 있습니다.

## 모델 지원 범위

기본 응답과 인계는 로컬 모의 프로필을 사용합니다. 실제 구독 사용량만 적용되는지 확인할 수 없어 Codex, Claude Code, Antigravity/Gemini, Command Code/DeepSeek는 비활성화했습니다. **실행 프로필 → 구독 CLI 연결 상태**에서 사유를 확인할 수 있습니다.

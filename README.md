# Agentrick

Windows 데스크톱의 세션에서 프롬프트를 보내고 실행 결과를 확인합니다. 여러 단계를 연결할 때는 별도의 워크플로 편집기를 사용합니다. 로컬 실행과 내장 예제는 모의 프로필을 사용하며, 설치된 Python 외에 계정·인터넷·패키지 설치가 필요 없습니다.

## Windows에서 실행

Windows 10/11에서 Tcl/Tk가 포함된 Python 3.12 이상을 사용합니다. 저장소 폴더에서 PowerShell로 실행합니다.

```powershell
py -3 -m agentrick
py -3 build.py
py -3 dist\Agentrick.pyzw
py -3 -m unittest discover -s tests -v
py -3 -m tests.desktop_smoke
```

빌드는 Python 표준 라이브러리로 만든 `dist\Agentrick.pyzw`입니다. 실행할 PC에도 Python과 Tcl/Tk가 필요합니다. 세션, 실행 이력, 그래프와 기본 작업 폴더는 `%LOCALAPPDATA%\agentrick`에 저장합니다. 별도 데이터 폴더를 사용하려면 `--data <폴더>`를 지정합니다.

## 앱 업데이트

창 상단에서 **Updates → Check for updates**를 선택합니다. 최신 정식 버전이 있으면 빌드 파일로 실행 중인 앱에 **Install and restart**가 표시됩니다. 업데이트는 GitHub Releases의 배포 파일 크기, SHA-256 및 패키지 버전을 확인합니다. 재시작에 실패하면 이전 패키지로 되돌립니다. 업데이트 후 일시정지한 로컬 실행은 세션 화면에서 재개할 수 있습니다.

소스에서 `py -3 -m agentrick`로 실행하는 경우에는 **Open release**에서 배포 파일을 받을 수 있습니다. 업데이트 메뉴가 없는 이전 빌드는 [Releases](https://github.com/meaterick/agentrick/releases)에서 새 `Agentrick.pyzw`를 한 번 내려받아 실행합니다. 앱은 **Check for updates**를 누를 때 GitHub에 연결합니다.

버전을 배포하려면 `agentrick/VERSION`의 버전을 올리고, 해당 커밋에 같은 버전의 태그를 푸시합니다. 예를 들어 버전이 `0.1.0`이면 `v0.1.0` 태그를 사용합니다. GitHub Actions가 Windows 검증 통과 후 해당 버전의 `Agentrick.pyzw`를 정식 릴리스로 게시합니다.

## 세션과 내장 예제

1. 빈 세션의 입력창에서 **Send** 또는 **Ctrl+Enter**를 누릅니다. 긴 프롬프트의 응답을 받는 도중 **Stop**을 눌러 중지할 수 있습니다. 앱을 다시 열면 같은 세션의 로그와 작업 파일을 이어서 사용할 수 있습니다.
2. **Run workflow…**에서 **Read → Test → Save**를 선택합니다. 기본 입력 `{"expected":"ready"}`는 `success.txt`를 만듭니다. 기대값을 `absent`로 바꾸면 실패 분기에서 `failure.txt`를 만듭니다. 대화의 변경 파일 줄을 두 번 클릭하면 diff가 열립니다.
3. **Session settings → Use handoff example → Save settings**를 선택한 뒤 프롬프트를 보냅니다. 처음 실행하면 A가 `sample.txt`를 수정하고 `new.txt`를 만듭니다. A의 한도를 소진하면 공동 한도 그룹의 A2를 건너뛰고 B가 이어서 수정합니다. 이 시나리오를 반복하려면 기본 작업 폴더에서 `new.txt`를 옮기거나, 설정에서 아직 존재하지 않는 다른 상대경로를 지정합니다.
4. **Run history**에서 실행을 선택합니다. **Pause**는 실행 중인 노드가 끝난 뒤 새 노드의 시작을 멈춥니다. **Resume**은 완료 결과를 재사용합니다. 실패 노드는 수정 후 **Selected node…**를 사용합니다. 쓰기가 진행 중이던 시점에 워커가 종료되면 파일을 확인하고 재시도하거나 완료로 확인합니다.

## 워크플로

**Workflows**에서 내장 예제를 복제하거나 새로 시작합니다. 캔버스에서 노드를 끌어서 배치하고 확대·축소할 수 있습니다. **Execution links**에서 실행 순서·분기 조건을, **Data bindings**에서 출력 포트와 입력 포트의 연결을 편집합니다. 선택한 노드의 입력, 작업 폴더 별칭, 승인된 위임 대상을 편집할 수 있습니다. 실행은 검증된 저장본의 버전, 입력, 프로필 순서와 리소스 참조를 고정합니다.

노드는 파일 읽기·쓰기, UTF-8 텍스트 포함 여부 테스트, 조건, 병렬, 합류, 모의 에이전트, 결과 저장을 지원합니다. 승인된 작업 폴더 안에서 텍스트 파일을 읽거나 쓸 수 있습니다. 가져오기는 검증된 JSON을 사용합니다. 내보내기는 레이아웃·노드·연결·입력·리소스 별칭만 포함합니다. 가져온 그래프의 별칭은 **Approved folder links**에서 다시 연결합니다. 자격 정보와 일치하는 경로·텍스트 패턴은 파일 스냅샷과 워크플로에 저장하지 않습니다.

## PC를 끈 뒤에도 실행

독립적으로 가동되는 Linux 호스트에 워커를 먼저 설치합니다. Windows 앱의 **Worker**에서 이 워커에 연결한 상태로 작업을 제출하면, Windows 앱과 SSH 터널이 닫혀도 워커가 계속 실행합니다. 워커의 SQLite와 작업 폴더는 원격 호스트에 있습니다. 사용할 파일은 호스트에 미리 배치하고 승인합니다.

### Linux 호스트에서 초기 설정

저장소를 호스트의 `~/agentrick`에 배치한 후 Python 3.12 이상에서 실행합니다.

```bash
cd ~/agentrick
mkdir -p ~/.config/agentrick ~/.config/systemd/user
chmod 700 ~/.config/agentrick
python3 -m agentrick worker init-token ~/.config/agentrick/worker.token
install -m 644 deploy/agentrick.service ~/.config/systemd/user/agentrick.service
systemctl --user daemon-reload
systemctl --user enable --now agentrick.service
```

호스트 관리자는 워커 계정에 `loginctl enable-linger <사용자명>`을 적용해 로그인 세션이 종료되어도 사용자 서비스를 유지할 수 있습니다. 서비스의 Python 경로는 해당 호스트의 Python 3.12 이상 설치 경로에 맞춥니다. 다른 프로젝트 폴더가 필요하면 활성 실행을 먼저 마치고 서비스를 중지한 상태에서 다음 명령으로 폴더를 등록한 뒤 서비스를 재시작합니다. 읽기 전용은 `--write`를 생략합니다.

```bash
python3 -m agentrick worker approve --data ~/.local/share/agentrick-worker --write MyProject /path/to/project
```

### Windows에서 원격 작업 시작

```powershell
ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 user@cloud-host
```

1. 앱의 **Worker**에서 `http://127.0.0.1:8765`와 워커 토큰을 입력합니다. 앱은 이 토큰을 Windows Credential Manager에 저장합니다. 호스트 서비스는 systemd 자격 정보로 토큰을 읽습니다.
2. 상단에 **Cloud worker**가 표시된 상태로 작업을 제출합니다. PC를 다시 켠 뒤 같은 워커로 연결하면 실행 결과와 세션 기록을 확인할 수 있습니다.
3. 워커 호스트 자체가 중단된 경우 서비스가 다시 시작되면 저장된 결과를 읽고 일시정지 상태를 복원합니다. 진행 중이던 쓰기의 결과가 불확실하면 확인을 기다립니다.

## 구독 CLI 상태

프로필 화면에서 공급자별 상태를 확인할 수 있습니다. 이번 구현에서는 실제 구독 연결을 활성화한 공급자가 없습니다. Codex와 Claude Code는 비대화형 CLI 문서가 있으나 유료 크레딧·추가 사용량으로 넘어가지 않는다는 보장을 확인하지 못했습니다. Antigravity/Gemini와 Command Code/DeepSeek도 해당 실행의 구독 전용 과금 경계를 확인하지 못했습니다. 모의 프로필로 스트리밍, 한도 그룹, 일시적 제한 재시도, 인증·일반·분류 불가·정책 중단, 소진 후 재개와 인계를 검증합니다.

- [Codex 비대화형 실행](https://developers.openai.com/codex/noninteractive) · [ChatGPT 크레딧](https://help.openai.com/en/articles/12642688)
- [Claude Code 비대화형 실행](https://code.claude.com/docs/en/headless) · [Claude 구독 추가 사용량](https://support.claude.com/en/articles/12429409)
- [Gemini CLI 할당량과 요금](https://geminicli.com/docs/resources/quota-and-pricing/)

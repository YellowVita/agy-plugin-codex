# Antigravity for Codex

Codex에서 agy에 조사를 맡기고 다른 일을 계속할 수 있습니다. 한 세션에 후속 질문을 보내거나 여러 작업 중 하나만 취소할 수 있습니다. Git 리뷰는 요청을 등록할 때 검토할 변경을 확정합니다.

## 설치

Node.js 18.18 이상, Git, Antigravity CLI가 필요합니다. Linux에서 Codex CLI 0.178.0과 agy 1.6.1로 검증했습니다. 사용자 설치에는 npm 의존성 설치나 별도 데몬이 필요 없습니다.

기존에 `agy-local`로 설치했다면 먼저 `codex plugin remove agy@agy-local`과 `codex plugin marketplace remove agy-local`을 차례로 실행하세요.

GitHub에서 마켓플레이스를 등록하고 플러그인을 설치합니다.

```sh
codex plugin marketplace add YellowVita/agy-plugin-codex
codex plugin add agy@yellowvita
```

작업할 프로젝트 폴더에서 평소처럼 `codex`를 실행하세요. 새 대화에서 `$agy:setup`으로 자동 인식한 프로젝트 경로를 확인할 수 있습니다. Git 리뷰를 하려면 저장소 최상위 폴더에서 시작하세요.

## 프로젝트 자동 인식

Codex가 대화별로 MCP 서버를 시작할 때 전달한 작업 디렉터리를 기본 프로젝트로 사용합니다. `agy_start`와 `agy_review`에서 `cwd`를 생략하면 이 경로를 사용합니다. 다른 프로젝트는 해당 폴더에서 새 대화를 열어 사용하세요. 대화 중 셸에서 `cd`를 실행해도 기존 서버의 범위는 바뀌지 않습니다.

- `AGY_ALLOWED_ROOTS`는 선택 사항입니다. 지정하면 자동 인식 범위와 겹치는 경로만 허용합니다. MCP 클라이언트가 제공하는 파일시스템 루트도 같은 방식으로 제한합니다. 여러 절대 경로는 Linux와 macOS에서 `:`, Windows에서 `;`로 구분합니다.
- 허용 루트의 실제 경로나 디렉터리 식별자가 바뀌면 해당 루트를 더 이상 신뢰하지 않습니다. 홈 디렉터리, 파일시스템 최상위, 플러그인 설치 폴더는 자동 허용하지 않습니다. 이런 경우 명시적으로 허용한 루트와 요청의 절대 경로가 필요합니다. 상위 Git 저장소로 자동 확장하지 않습니다.
- 서버 번들은 기본적으로 `$CODEX_HOME/plugins/cache/yellowvita/agy/local/dist/server.mjs`에서 찾습니다. CODEX_HOME의 기본값은 `~/.codex`입니다. 다른 위치에 설치했다면 `AGY_PLUGIN_ROOT`에 `dist`를 포함하는 플러그인 폴더의 절대 경로를 지정하세요. 작업 폴더에서 번들을 검색하지 않습니다. agy 실행 파일이 PATH에 없으면 `AGY_BIN`에 절대 경로를 지정합니다.

## 대화 예시

| 요청 | 동작 |
| --- | --- |
| `$agy:setup` | 자동 인식한 프로젝트, 설치, ACP 연결, 인증과 모델 조회 상태 확인 |
| `$agy:antigravity 테스트 실패 원인을 조사해 줘. 그동안 너는 문서를 정리해 줘.` | 조사를 비동기로 시작하고 다른 작업 진행 |
| `방금 그 agy 세션에 최소 재현 조건을 물어봐.` | 같은 대화에서 후속 질문 |
| `실행 중인 agy 작업을 보여 주고 문서 조사만 취소해 줘.` | 목록을 조회하고 선택한 작업만 취소 |
| `$agy:review --dry-run` | agy를 호출하지 않고 대상과 제외 파일 확인 |
| `$agy:review --staged` | 스테이징한 변경만 검토 |
| `$agy:review --base main 오류 처리 중심으로 검토해 줘.` | main과 HEAD의 공통 조상부터 HEAD까지 검토 |

기본 리뷰는 미추적 파일을 포함한 작업 트리를 검사합니다. 깨끗하면 origin/HEAD, 로컬 main, master 순서로 비교 기준을 찾습니다. 미리보기와 실제 요청은 별개입니다. 실제 등록 시점의 자료를 저장소 밖의 비공개 임시 폴더에 만들고 실행 전에 다시 대조합니다. 서브모듈 변경은 제외 목록에 표시합니다. 내부 변경은 해당 서브모듈에서 별도로 검토하세요. 전체 저장소는 복제하지 않아 주변 코드는 바뀔 수 있습니다.

## 실행과 권한

- `agy_start`는 작업 ID와 대화 ID를 반환합니다. `agy_status`, `agy_list`로 진행 상황을 보고 `agy_wait`로 결과를 받습니다. 한 번에 최대 30초를 기다립니다. 대기가 끝나도 실행은 계속됩니다. 접근 권한이 회수돼도 같은 연결에서 발급한 작업 ID로 `agy_cancel`을 호출할 수 있습니다. 취소 요청은 작업 ID와 상태만 반환합니다.
- `agy_reply`는 유휴 대화에 새 작업을 등록합니다. 같은 대화에서는 한 번에 한 요청만 처리합니다. `agy_review`는 JSON Schema로 결과를 검사하는 별도 작업입니다. 대화 ID가 없습니다.
- 등록 응답을 잃었으면 같은 작업에 같은 `requestId`와 같은 입력을 사용합니다. 기존 결과가 보존되는 동안 중복 실행을 막습니다. 다른 작업에는 새 ID를 씁니다.
- 동시 실행 2개, 대기 16개, 실행 제한 10분입니다. 유휴 대화는 최대 2개를 10분간 유지합니다. 완료된 결과는 30분, 100건, 총 16 MiB 중 먼저 도달한 한도까지 보관합니다. MCP 서버 종료 시 작업과 대화 연결이 종료됩니다. agy 자체의 대화 기록은 별도로 관리됩니다.
- 기본 `read`는 읽기 지시를 전달하고 ACP가 보내는 추가 승인 요청을 거절합니다. 기존 agy 권한 규칙이 자동 승인한 행동까지 차단하지는 못합니다. **쓰기 차단이 필수인 경우 현재 버전에서는 실행하지 마세요.** `strict-read` 요청은 두 실행 경로 모두 전송 전에 거부됩니다. 일반 작업의 `write`는 사용자가 agy에 수정을 명시했을 때만 사용합니다.
- 허용 루트는 서버가 받는 프로젝트 경로를 제한합니다. agy 자체의 파일 접근을 격리하지는 않습니다. agy는 외부 서비스입니다. 리뷰 자료에서 .env 계열과 일부 키 파일을 제외하고 미추적 파일은 1 MiB 이하의 일반 텍스트만 포함합니다. 파일명 필터는 코드에 포함된 비밀을 탐지하지 않습니다.
- `changedDuringReview`가 참이면 Git 상태, 검토 자료가 바뀌었거나 재검증이 실패한 것입니다. 이미 수정된 파일의 추가 변경이나 저장소 밖의 변경은 상태 비교로 놓칠 수 있습니다.

## 오류가 발생하면

| 상태 | 대응 |
| --- | --- |
| `NO_ROOTS`, `PROJECT_REQUIRED`, `OUTSIDE_PROJECT` | 프로젝트 루트에서 새 대화를 열고 `$agy:setup`에서 인식한 경로와 추가 제한을 확인합니다. |
| `PROJECT_CHANGED` | 프로젝트 폴더가 교체됐습니다. 실제 경로와 허용 루트를 확인하고 새 대화에서 시작합니다. |
| `PROTECTION_UNAVAILABLE` | 요청한 쓰기 차단을 보장할 수 없습니다. 임의로 보호 수준을 낮추지 않습니다. |
| `SNAPSHOT_CHANGED` | 검토 범위를 다시 확인하고 새 요청을 등록합니다. |
| `SESSION_BUSY` | 앞선 작업이 끝날 때까지 기다립니다. |
| `SESSION_UNAVAILABLE`, `TASK_UNAVAILABLE` | 만료, 취소, 서버 재시작 여부를 확인합니다. 기존 맥락이 필요하면 새 요청에 명시합니다. |
| `REQUEST_CONFLICT` | 같은 요청 ID에 다른 입력을 사용했습니다. 새 작업은 새 ID를 사용합니다. |
| 로그인 실패 | 터미널에서 `agy login --status`로 확인합니다. ADC 환경과 모델 조회 실패는 따로 진단합니다. |

## 개발과 검증

```sh
npm ci
npm run typecheck
npm run build
npm run check-build
npm run check-version
npm test
npm run test:install
```

`npm test`는 모의 agy와 임시 저장소를 사용합니다. `test:install`은 임시 CODEX_HOME에 설치해 Codex가 도구 8개와 스킬 3개를 인식하는지 검사합니다. 선택 사항인 `npm run test:live`는 빈 임시 폴더에서 **실제 agy 모델을 호출**하므로 계정 사용량이 발생할 수 있습니다.

배포 시 `plugins/agy/dist/server.mjs`와 스크립트, 스키마를 함께 포함합니다. Codex 호환용 `.mcp.json`과 `mcp.json`은 동일하게 유지합니다. 로컬 변경을 직접 사용하려면 GitHub 등록 대신 저장소 루트에서 `codex plugin marketplace add "$PWD"`로 등록합니다. 변경 후 번들을 빌드하고 `codex plugin add agy@yellowvita`로 설치 캐시를 갱신하고 새 대화에서 사용합니다. 기존 CLI는 `node plugins/agy/scripts/agy-task.mjs --help`로 확인할 수 있습니다.

## 제거

```sh
codex plugin remove agy@yellowvita
codex plugin marketplace remove yellowvita
```

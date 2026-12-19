# Antigravity for Codex

Codex에서 agy에 조사를 맡기고 다른 일을 계속할 수 있습니다. 한 세션에 후속 질문을 보내거나 여러 작업 중 하나만 취소할 수 있습니다.

## 설치

Node.js 18.18 이상, Git, Antigravity CLI가 필요합니다. Linux에서 Codex CLI 0.178.0과 agy 1.6.1로 검증했습니다. 사용자 설치에는 npm 의존성 설치나 별도 데몬이 필요 없습니다.

기존에 `agy-local`로 설치했다면 먼저 `codex plugin remove agy@agy-local`과 `codex plugin marketplace remove agy-local`을 차례로 실행하세요.

GitHub에서 마켓플레이스를 등록하고 플러그인을 설치합니다.

```sh
codex plugin marketplace add YellowVita/agy-plugin-codex
codex plugin add agy@yellowvita
```

작업할 프로젝트 폴더에서 평소처럼 `codex`를 실행하세요. 새 대화에서 `$agy:setup`으로 자동 인식한 프로젝트 경로를 확인할 수 있습니다.

## 프로젝트 자동 인식

Codex가 대화별로 MCP 서버를 시작할 때 전달한 작업 디렉터리를 기본 프로젝트로 사용합니다. `agy_start`에서 `cwd`를 생략하면 이 경로를 사용합니다. 다른 프로젝트는 해당 폴더에서 새 대화를 열어 사용하세요. 대화 중 셸에서 `cd`를 실행해도 기존 서버의 범위는 바뀌지 않습니다.

- `AGY_ALLOWED_ROOTS`는 선택 사항입니다. 지정하면 자동 인식 범위와 겹치는 경로만 허용합니다. MCP 클라이언트가 제공하는 파일시스템 루트도 같은 방식으로 제한합니다. 여러 절대 경로는 Linux와 macOS에서 `:`, Windows에서 `;`로 구분합니다.
- 허용 루트의 실제 경로나 디렉터리 식별자가 바뀌면 해당 루트를 더 이상 신뢰하지 않습니다. 홈 디렉터리, 파일시스템 최상위, 플러그인 설치 폴더는 자동 허용하지 않습니다. 이런 경우 명시적으로 허용한 루트와 요청의 절대 경로가 필요합니다. 상위 Git 저장소로 자동 확장하지 않습니다.
- 서버 번들은 기본적으로 `$CODEX_HOME/plugins/cache/yellowvita/agy/local/dist/server.mjs`에서 찾습니다. CODEX_HOME의 기본값은 `~/.codex`입니다. 다른 위치에 설치했다면 `AGY_PLUGIN_ROOT`에 `dist`를 포함하는 플러그인 폴더의 절대 경로를 지정하세요. 작업 폴더에서 번들을 검색하지 않습니다. agy 실행 파일이 PATH에 없으면 `AGY_BIN`에 절대 경로를 지정합니다.

## 대화 예시

| 요청 | 동작 |
| --- | --- |
| `agy에서 쓸 수 있는 모델과 추론 강도를 보여 줘.` | 모델 ID, 이름, 모델별 지원 강도와 기본 설정 조회 |
| `agy에서 Gemini Carbon으로 추론 강도 low를 사용해 원인을 조사해 줘.` | 지정한 모델과 강도로 작업 시작 |
| `$agy:setup` | 자동 인식한 프로젝트, 설치, ACP 연결, 인증과 모델 조회 상태 확인 |
| `$agy:antigravity 테스트 실패 원인을 조사해 줘. 그동안 너는 문서를 정리해 줘.` | 조사를 비동기로 시작하고 다른 작업 진행 |
| `방금 그 agy 세션에 최소 재현 조건을 물어봐.` | 같은 대화에서 후속 질문 |
| `실행 중인 agy 작업을 보여 주고 문서 조사만 취소해 줘.` | 목록을 조회하고 선택한 작업만 취소 |
| `agy로 현재 변경 사항을 리뷰해 줘.` | 파일을 수정하지 않도록 요청하고 결과 확인 |
| `같은 agy 세션에 두 번째 지적의 재현 조건을 물어봐.` | 이전 응답을 바탕으로 후속 질문 |

코드 리뷰도 `agy_start`와 `agy_reply`를 사용합니다. 플러그인은 Git 변경 사항을 고정하거나 민감한 파일을 자동으로 제외하지 않습니다. 작업 중 파일이 바뀌면 처음 검토한 내용과 후속 답변의 기준이 달라질 수 있습니다.

## 모델과 추론 강도

`agy_models`는 별도 ACP 세션에서 프롬프트를 보내지 않고 모델 목록을 조회합니다. `defaultModel`과 `defaultEffort`는 새 세션의 기본 모델과 추론 강도입니다. `models`의 각 항목은 `id`, `name`, `efforts`를 포함합니다. `agy_check`의 `modelCount`는 CLI 진단용으로, 강도별 항목이 따로 집계될 수 있습니다.

`agy_start`에는 조회한 모델의 ID와 해당 모델이 지원하는 강도를 사용하세요.

```json
{
  "prompt": "파일을 수정하지 말고 테스트 실패 원인을 조사해 줘.",
  "model": "gemini-4-carbon",
  "effort": "low"
}
```

- `model`을 생략하면 agy의 기본 모델을, `effort`를 생략하면 선택한 모델의 초기 설정을 사용합니다. `efforts: []`는 강도 선택을 지원하지 않는다는 뜻입니다.
- 특정 모델의 강도를 조회하지 못해도 나머지 목록은 반환됩니다. 실패한 항목은 `efforts: null`과 `error`를 표시합니다.
- 세션이 열린 뒤 `agy_status`와 `agy_wait`에서 적용된 모델과 강도를 확인할 수 있습니다. 후속 질문은 같은 설정을 유지합니다.
- 모델과 지원 강도는 계정과 버전에 따라 달라집니다. 지원하지 않는 조합이면 프롬프트 전송 전에 작업이 실패합니다.

## 세션 설정

`agy_start`에서 agy의 실행 모드와 도구 승인 정책을 각각 선택합니다. 생략한 항목은 agy에 저장한 설정과 agy 자체 기본값을 따릅니다. **저장된 정책이 `always-proceed`이면 별도 지정 없이도 도구 사용이 자동 승인될 수 있습니다.** 예를 들어 “agy에 `agentMode=plan`, `toolPermission=strict`로 리팩터링 계획을 요청해 줘”라고 말할 수 있습니다.

| 설정 | 선택지 |
| --- | --- |
| `agentMode` | `auto`, `default`, `accept-edits`, `plan` |
| `toolPermission` | `request-review`, `strict`, `proceed-in-sandbox`, `always-proceed` |

- `default`는 일반 실행, `plan`은 계획 수립에 사용합니다. `accept-edits`는 작업 공간 내 편집을 자동 승인하고, `auto`는 편집과 명령 실행을 agy가 판단합니다.
- `strict`는 승인을 요청하고 `always-proceed`는 도구 사용을 자동 승인합니다. 두 설정은 `auto`의 승인 판단에 우선합니다.
- `request-review`는 일반적으로 쓰기와 명령 실행 등에 승인을 요청합니다. `proceed-in-sandbox`는 샌드박스 내부 명령을 자동 승인합니다. 플러그인은 `--sandbox`나 `--dangerously-skip-permissions`를 강제로 추가하지 않습니다.
- `agy_check`에서 전역 설정을 확인하세요. 작업 등록 시 생략한 항목은 등록 응답에도 없을 수 있습니다. 저장된 모드는 ACP의 `session/set_mode`로 적용합니다. 저장된 모드도 없으면 ACP의 초기 모드를 유지합니다. 세션이 열린 뒤 `agy_status`에서 적용된 모드와 승인 정책을 확인하세요. `agy_reply`는 같은 설정을 이어받습니다. 설정을 바꾸려면 새 작업을 시작하세요.

기존 `mode` 인자는 제거했습니다. 조사만 필요하면 프롬프트에 파일을 수정하지 말라고 명시하세요. 자세한 동작은 [agy 공식 설정 문서](https://antigravity.google/docs/agent-settings/)를 참고하세요.

## 백그라운드 대기

Codex는 `agy_start`와 `agy_reply`가 반환한 경로로 `node <watch.script> <watch.directory>`를 실행하고 다른 일을 계속할 수 있습니다. 플러그인 스킬이 이 절차를 안내합니다. 별도 데몬이나 훅 설정은 필요 없습니다.

- `agy-watch`는 작업별 임시 디렉터리를 감시합니다. 승인 요청이나 작업 종료(성공, 실패, 취소)가 있으면 `AGY_READY`를 출력하고 종료합니다. 이미 대기 중인 요청이나 완료된 작업도 감지합니다.
- 여러 작업을 기다릴 때는 같은 명령에 각 작업의 감시 디렉터리를 순서대로 추가합니다. 하나라도 준비되면 즉시 종료하며, 예를 들어 `AGY_READY 2 3`은 두 번째와 세 번째 작업에 확인할 내용이 있다는 뜻입니다. 승인 요청을 먼저 처리한 뒤 남은 작업을 함께 감시합니다.
- 신호에는 요청 내용이나 결과가 없습니다. Codex는 `agy_wait`에 `timeoutMs=0`을 지정해 현재 상태와 결과를 확인하고, 승인 요청을 처리한 뒤 다시 감시합니다.
- 감시 시간에 상한은 없습니다. 감시 명령은 샌드박스에서 읽을 수 있는 파일 신호만 사용합니다. 처음 작업을 등록하면 MCP 서버당 정리용 자식 프로세스 하나가 시작됩니다. 서버가 강제 종료돼도 파이프가 닫히면 이 프로세스가 신호 디렉터리를 정리하고 종료합니다.
- 백그라운드 명령 종료는 이미 끝난 Codex 턴을 재개하지 않습니다. 다른 일이 없으면 Codex는 터미널 세션을 기다립니다. 임시 경로에 접근할 수 없거나 감시가 실패하면 기존 MCP 대기를 사용합니다.

## 실행과 권한

- `agy_start`는 작업 ID와 대화 ID를 반환합니다. `agy_status`, `agy_list`로 진행 상황을 보고 `agy_wait`로 결과를 받습니다. `timeoutMs`를 생략하면 이벤트까지 기다리고, 0이면 즉시 조회합니다. 양수는 해당 호출에만 적용할 대기 시간입니다. MCP 클라이언트의 호출 시간 제한으로 대기가 끝나도 서버 연결이 유지되면 작업은 계속됩니다. 접근 권한이 회수돼도 같은 연결에서 발급한 작업 ID로 `agy_cancel`을 호출할 수 있습니다. 취소 요청은 작업 ID와 상태만 반환합니다.
- `agy_reply`는 같은 세션에 후속 요청을 등록합니다. 응답과 권한 요청이 섞이지 않도록 같은 세션은 등록 순서대로 처리합니다. 다른 세션은 독립적으로 실행됩니다. 실행 중인 작업을 취소해 세션이 닫히면 해당 세션의 후속 요청도 실행할 수 없습니다.
- 등록 응답을 잃었으면 같은 작업에 같은 `requestId`와 같은 입력을 사용합니다. 기존 결과가 보존되는 동안 중복 실행을 막습니다. 다른 작업에는 새 ID를 씁니다.
- 플러그인은 실행 시간, 동시 작업 수, 대기열 길이, 입력 및 출력 크기에 별도 상한을 두지 않습니다. 세션과 완료 결과를 시간이나 용량에 따라 삭제하지 않으므로 작업이 많으면 프로세스 수와 메모리 사용량이 늘어납니다. MCP 서버가 종료되면 실행 중인 작업과 대화 연결이 종료되고 메모리에 보관한 결과도 사라집니다. agy 자체의 대화 기록은 별도로 관리됩니다.
- 모든 작업은 ACP를 사용합니다. 세션별 임시 설정 폴더에 기존 설정을 복사하고 선택한 설정을 적용합니다. 전역 설정은 유지됩니다. agy 1.6.1에서 `--cli_dir_name`으로 검증했습니다. 설정은 세션 시작 시 읽으며, 프로세스 종료 시 임시 폴더를 정리합니다.
- 승인 요청이 도착하면 `agy_wait`가 `awaiting_permission`을 반환합니다. `permission.toolCall`과 `permission.options`를 확인하고 `agy_permission`에 `taskId`, `permissionId`, `decision`을 보냅니다. 같은 종류의 선택지가 여러 개면 `optionId`도 지정합니다.
- `decision`은 agy가 제시한 `allow_once`, `reject_once`, `allow_always`, `reject_always` 중에서 고릅니다. 지속적인 결정은 사용자가 명시적으로 허용한 경우에만 사용합니다. 적합한 선택지가 없으면 `cancel`로 해당 요청을 취소할 수 있습니다. 플러그인은 시간 경과에 따라 요청을 자동 거절하지 않습니다.
- agy가 개별 요청을 철회하면 해당 요청만 대기열에서 제거합니다. Codex가 승인 결정을 전달하기 전에 호출을 취소하면 해당 결정은 적용되지 않습니다. 이미 전달한 승인은 취소할 수 없습니다.
- **쓰기 차단이 필수인 경우 실행하지 마세요.** 자동 승인되는 동작은 Codex에 승인 요청이 전달되지 않아 가로막을 수 없습니다.
- 허용 루트는 서버가 받는 프로젝트 경로를 제한합니다. agy 자체의 파일 접근을 격리하지는 않습니다. agy는 외부 서비스입니다. 프롬프트에 비밀을 포함하지 말고 민감한 파일의 읽기 요청은 거절하세요.

## 오류가 발생하면

| 상태 | 대응 |
| --- | --- |
| `NO_ROOTS`, `PROJECT_REQUIRED`, `OUTSIDE_PROJECT` | 프로젝트 루트에서 새 대화를 열고 `$agy:setup`에서 인식한 경로와 추가 제한을 확인합니다. |
| `PROJECT_CHANGED` | 프로젝트 폴더가 교체됐습니다. 실제 경로와 허용 루트를 확인하고 새 대화에서 시작합니다. |
| `SETTINGS_UNREADABLE` | `~/.gemini/antigravity-cli/settings.json`의 읽기 권한과 JSON 형식을 확인하세요. |
| `PROFILE_UNWRITABLE` | agy 설정 폴더에 세션별 임시 폴더와 파일을 만들 수 있는지, 저장 공간이 충분한지 확인하세요. |
| `MODELS_UNAVAILABLE` | 현재 ACP 세션이 모델 목록을 제공하지 않습니다. agy 버전과 로그인 상태를 확인하세요. |
| `MODEL_UNAVAILABLE`, `EFFORT_UNAVAILABLE` | `agy_models`에서 현재 모델 ID와 지원 강도를 확인하고 새 작업을 시작하세요. |
| `MODE_UNAVAILABLE` | agy가 선택한 실행 모드를 제공하지 않거나 전환하지 못했습니다. 다른 모드를 지정해 새 작업을 시작하세요. |
| `PERMISSION_OPTION_UNAVAILABLE` | 현재 요청의 `options`에 있는 종류와 고유한 `optionId`를 확인합니다. |
| `SESSION_UNAVAILABLE`, `TASK_UNAVAILABLE` | 세션 종료, 취소, 서버 재시작 여부를 확인합니다. 기존 맥락이 필요하면 새 요청에 명시합니다. |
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

`npm test`는 모의 agy와 임시 저장소를 사용합니다. `test:install`은 격리된 HOME과 CODEX_HOME에 설치해 Codex가 도구 9개와 스킬 2개를 인식하는지 검사합니다. 선택 사항인 `npm run test:live`, `node tests/live-permissions.mjs`, `node tests/live-models.mjs`는 임시 프로젝트에서 **실제 agy 모델을 호출**하므로 계정 사용량이 발생할 수 있습니다. 각각 후속 대화와 취소, 파일 권한 처리, 모델 및 추론 강도 선택을 확인합니다. 선택 가능한 강도가 있는 모델이 없으면 마지막 검사는 건너뜁니다.

배포 시 `plugins/agy/dist/server.mjs`, `plugins/agy/scripts/agy-watch.mjs`, `plugins/agy/scripts/agy-watch-cleanup.mjs`와 두 스킬을 함께 포함합니다. Codex 호환용 `.mcp.json`과 `mcp.json`은 동일하게 유지합니다. 로컬 변경을 직접 사용하려면 GitHub 등록 대신 저장소 루트에서 `codex plugin marketplace add "$PWD"`로 등록합니다. 변경 후 번들을 빌드하고 `codex plugin add agy@yellowvita`로 설치 캐시를 갱신하고 새 대화에서 사용합니다.

## 제거

```sh
codex plugin remove agy@yellowvita
codex plugin marketplace remove yellowvita
```

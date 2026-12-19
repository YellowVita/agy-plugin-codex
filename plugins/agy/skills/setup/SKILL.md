---
name: setup
description: agy 또는 Antigravity CLI의 설치, 로그인, 버전, 권한이나 연결 오류를 진단할 때 사용한다.
---

# agy 연결 확인

먼저 인자 없이 agy_check를 호출한다. projectRoot로 자동 인식된 경로와 projectError가 있으면 그 원인을 알려 준다. 설치 버전, ACP 연결, 인증 방식, 모델 조회, 설정 파일의 toolPermission과 agentMode, rootsConfigured, strictRead를 요약한다. 모델 조회 실패를 로그인 실패로 단정하지 않는다.

- 실행 파일이 없으면 PATH 또는 절대 경로 AGY_BIN을 확인한다. ACP 검증 버전은 1.6.1이다. signed-out이면 터미널에서 agy login을 안내한다. ADC 환경은 계정 로그인과 구분한다.
- NO_ROOTS, PROJECT_REQUIRED, OUTSIDE_PROJECT가 발생하면 프로젝트 폴더에서 새 대화를 열도록 안내한다. Git 리뷰는 저장소 최상위에서 시작한다. AGY_ALLOWED_ROOTS는 추가 제한이 필요할 때만 사용한다.
- read는 편집 차단을 보장하지 않는다. strictRead=false이면 보호가 필요한 작업은 실행하지 않는다.
- MCP 자체를 사용할 수 없을 때만 설치 진단으로 아래 명령을 실행한다. AGY_ROOT는 이 SKILL.md를 담은 디렉터리에서 두 단계 위다. 작업 실행이나 재전송에는 사용하지 않는다.

```sh
node "$AGY_ROOT/scripts/agy-task.mjs" --check
```

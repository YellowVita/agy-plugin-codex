---
name: setup
description: agy 또는 Antigravity CLI의 설치, 로그인, 버전, 권한이나 연결 오류를 진단할 때 사용한다.
---

# agy 연결 확인

먼저 인자 없이 agy_check를 호출한다. projectRoot로 자동 인식된 경로와 projectError가 있으면 그 원인을 알려 준다. 설치 버전, ACP 연결, 인증 방식, 모델 조회, 설정 파일의 toolPermission과 agentMode, rootsConfigured, strictRead를 요약한다. 전역 설정, 플러그인 기본값 acpDefaults, 각 작업의 agy_status에서 확인하는 agentMode와 toolPermission을 구분한다. modelCount는 CLI 진단용이다. ACP 모델 목록과 추론 강도는 agy_models로 조회한다. 모델 조회 실패를 로그인 실패로 단정하지 않는다.

- acp=false면 acpError를 확인한다. SETTINGS_UNREADABLE이면 설정 파일의 형식과 읽기 권한을, PROFILE_UNWRITABLE이면 설정 디렉터리의 쓰기 권한과 저장 공간을 확인한다. TIMEOUT은 시간 초과로 보고한다.
- 실행 파일이 없으면 PATH 또는 절대 경로 AGY_BIN을 확인한다. ACP 검증 버전은 1.6.1이다. signed-out이면 터미널에서 agy login을 안내한다. ADC 환경은 계정 로그인과 구분한다.
- NO_ROOTS, PROJECT_REQUIRED, OUTSIDE_PROJECT가 발생하면 프로젝트 폴더에서 새 대화를 열도록 안내한다. AGY_ALLOWED_ROOTS는 추가 제한이 필요할 때만 사용한다.
- strict도 편집 차단을 보장하지 않는다. strictRead=false이면 보호가 필요한 작업은 실행하지 않는다.
- MCP 자체에 연결되지 않으면 플러그인 설치와 Node.js 경로를 확인한다. 터미널에서 agy --version, agy login --status, agy models로 CLI 설치와 인증을 따로 진단한다. 진단 과정에서 작업을 재전송하지 않는다.

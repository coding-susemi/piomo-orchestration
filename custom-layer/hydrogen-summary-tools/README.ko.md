# Hydrogen 전용 요약의 실행 도구 선언 제외

현재 상태: 격리 검사 10/10 통과. 기존 전역 설치와 현재 runtime48fad 세 사본에 관리 델타 디스크 적용 완료, 적용 뒤 행동 probe 통과. 실제 기존 writer 코드 로드·공식 `/compact` 수용은 아직 미검증이며 별도로 기록한다.

## 원인과 범위

2026-11-15 동일 모델·시스템·합성 사용자 입력에서 활성 실행 도구 29개를 추가하면 HTTP 200이 429로 바뀌었다. 이 대조의 원장은 `HYDROGEN-TOOL-CONTROL-20261115.json`이다.

`generateSummaryMessage()`는 선택된 요약 모델에 세션의 실행 도구 선언을 무조건 전달한다. 델타는 이 함수의 `requestContext.tools` 표현식 하나에만 조건을 추가한다.

- provider가 `antigravity-ocx`, 모델 ID가 `google-antigravity/gemini-4-hydrogen`인 요약 요청만 선언을 제외한다.
- 원래 native 메시지의 tool call·tool result와 전달 순서는 유지한다.
- 다른 요약 모델과 일반 실행 요청은 바꾸지 않는다.
- 시스템 문구·출력 예산·추론 옵션·계정·인증·프로필·폴백·세션 수용 검사는 바꾸지 않는다.
- V8 수동 복구 확장이나 새 요약 명령으로 기본 경로를 대체하지 않는다.

## 기존 슬롯과 실제 로드

기존 `senpi-opencode-compaction-session`과 같은 anchor 기반 관리 슬롯이다. SDK, 실제 bundle chunk, `session-worker.js` 세 사본을 함께 검사한다. 임의 편집 대신 이 저장소의 패치·정확한 기준 해시·원본 백업·검사를 사용한다.

사용자 `session_before_compact` hook은 내장 handler가 실패·취소하면 도달하지 않는다. `DefaultResourceLoader`는 import된 builtin factory를 보관하고 `/reload`에서도 재사용한다. 따라서 디스크 수정과 현재 프로세스의 실제 로드는 다르다. 현재 game/host를 강제 종료하지 않으며, 안전한 공식 코드 재적재가 확인되기 전에는 실사용 복구를 주장하지 않는다.

## 명령

```text
node patch.mjs --senpi-root <root> --check
node patch.mjs --senpi-root <root> --apply
node probe.mjs --senpi-root <root> --strict
node patch.mjs --senpi-root <root> --remove
node --experimental-vm-modules --test patch.test.mjs
```

`--check`는 쓰지 않는다. `candidate/reapply`, `patched/keep`, `upstream-fixed/retire`, `needs-review`를 구분한다. 모르는 전체 기준 해시·부분 마커·사본 누락은 거절한다. 적용 전 모든 대상을 먼저 검증하고 각 쓰기 직전 변경 여부도 확인한다.

백업 접미사는 `.bak-hydrogen-summary-tools`다. 제거는 우리 표현식만 역변환한다. 전체 백업을 덮어써 다른 수리를 지우지 않는다. 이웃 변경으로 기준 해시가 달라졌다면 자동 적용·제거 대신 재도출한다.

## 겹친 관리 델타와 기준 해시

`senpi-freeze-fix`도 2026.11.19-5에서 `chunk-TKWH62JR.js`와 `session-worker.js`를 같은 파일에 적용한다. 그래서 이 델타의 역변환 기준 해시는 공식 원본 하나가 아니라 peer 조합별로 달라진다. `pins.json`의 `layered`에는 그 조합에서 실제로 검증한 역변환 해시만 적는다. 목록에 없는 해시는 계속 `rederive`로 거절한다. 2026-11-23에 freeze-fix가 겹친 두 사본의 해시를 추가했고, core SDK 사본은 공식 기준 해시 그대로 통과했다.

행동 프로브는 각 캡처를 15초로 제한한다. 새 SDK helper 시그니처가 바뀌어 생성 본문이 끝나지 않으면 `PROBE_TIMEOUT_15000MS` 오류로 `needs-review`를 출력하고, Node의 unsettled top-level await(exit 13)로 검사 전체를 멈추지 않는다.

## 검사와 은퇴

검사는 실제 SDK·두 bundle에서 생성 함수 본문을 추출해 transport를 격리하여 실행한다. 전후 29/0 선언, 다른 모델 보존, native 호출·응답 보존, 출력·추론·헤더·extraBody 보존, 구문·정확한 역변환을 확인한다. projection helper는 고정 입력 fixture다. 실제 writer의 공식 경로 증명을 대신하지 않는다.

업데이트 시 새 공식 사본 모두에서 같은 행동 프로브가 통과하고 관리 마커가 없을 때만 `upstream-fixed`로 은퇴를 권고한다. anchor 부재나 버전 번호만으로 은퇴하지 않는다. 새 구문·helper·해시를 인식하지 못하면 `needs-review`다.

실사용·공식 경로 영수증:

```text
C:/Users/USER/orca/projects/기타 작업/.omo/research/permission-readiness-restarts-20261112/HYDROGEN-AUTO-COMPACTION-FIX-20261115.json
```

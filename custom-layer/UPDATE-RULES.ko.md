# 업데이트 때 커스텀 보존 규칙

대상 목록은 [`PATCHES.md`](PATCHES.md) 하나뿐이다. 이 문서는 그 행 이름별로 업데이트 때 지킬
규칙만 담는다. 행을 여기에 다시 나열하지 않는다.

2026-10-21에 omo-check 스킬의 `references/stable-500-custom-patches.md`에서 옮겨 왔다.
옮긴 규칙은 그대로 두고, 대상 경로처럼 원장과 겹치는 내용만 원장으로 넘겼다.

소유자 요청: 업데이트할 때 R19뿐 아니라 조금씩 적용한 커스텀도 에이전트가 기억해서
빠짐없이 처리한다. 개별 패치 이름을 다시 요청할 필요가 없다.
`omo-check`와 업데이트 절차는 업데이트나 점검을 요청받았을 때만 이 문서를 따른다.
예약 실행이나 무단 설치를 뜻하지 않는다.

## 1. 먼저 실제 적용 상태를 읽는다

- 레인은 `C:/Users/USER/.omo-stable-500`, 홈은 `<lane>/home`, 설정 루트는 `<home>/.omo`다.
  실제 설치는 `C:/Users/USER/.bun/install/global/node_modules`에 있다.
- `omo.cmd`의 실행 파일·플러그인·재진입·버전, `agent/settings.json`의 확장 경로,
  `agent/extensions`의 연결 파일과 그 대상, 각 제품의 현재 세대 기록을 읽는다.
- `node custom-layer/check-patches.mjs --strict --json`을 실행하고 출력을 증거로 남긴다.
  - exit 1(fail): 실패를 고치거나 원장을 바로잡기 전에는 업데이트를 진행하지 않는다.
  - exit 3(incomplete): `unverified` 줄마다 처리 결과를 업데이트 영수증에 적는다.
  - 원장에 없는 새 사용자 확장이 나오면 `PATCHES.md`에 행을, 검사기에 같은 이름의 행을
    추가하고 근거와 검증 방법을 함께 적는다.
- 원장의 세대 번호는 기록 시점의 스냅샷이다. 이후에는 실제 연결을 따르고 옛 세대를 덮어쓰지 않는다.
- 파일 존재, 해시 보존, 실제 로드, 기능 작동은 서로 다른 결과다. 미시험은 미시험으로 남긴다.

## 2. 모든 행에 공통으로 적용

1. 현재 연결된 세대·외부 경로·실재 파일·해시·새 엔진에 의존하는 API를 먼저 기록한다.
   `current.json`과 연결이 다르면 어느 쪽이 실제로 로드되는지 확인하고, 임의로 되돌리지 않는다.
2. 항목마다 **유지 / 새 버전용 재이식 / 공식 수정으로 대체(은퇴) / 판정 불가**로 분류하고
   근거를 남긴다. 파일 보존만으로 기능 호환이 끝났다고 보고하지 않는다.
   공식 원본에서 행동 프로브를 실행한다. 프로브가 코드를 알아보지 못하면 판정 불가로 남긴다.
3. 업데이트 전에 필요한 소스·활성 세대·연결·상태·설정을 보존한다.
   원본 패키지 변경과 독립 확장 보존을 나누고, 다른 세션의 새 변경을 옛 백업으로 덮어쓰지 않는다.
4. 수정이 필요하면 해당 제품의 기존 시험과 격리 동작을 먼저 통과시킨다.
   화면이 있는 기능은 실제 화면에서 확인한다. 소유자 창은 함부로 닫거나 재시작하지 않는다.
5. 새 실행에서 실제 로드와 해당 기능의 시험 범위를 남긴 뒤 원장을 현재 상태로 갱신한다.
   사용자에게 R19 등 개별 이름을 다시 기억해서 지시하라고 요구하지 않는다.

상황판·대시보드 등은 원본 패키지 패치가 아니라 독립 확장이다. 업데이트 때 무조건 다시
설치하지 않고, 실제 연결·대상 파일 보존과 호환성을 확인한다.

## 3. 행별 규칙

### luna-native-fallback-20261116

`task-no-fallback-pkg`의 현재 보존 소스와 설치 핀은 지정된 Luna low만 허용한 후보를 가리킨다.
이전 blanket-block 원본은 이 델타의 `original.js`에 보존한다. 업데이트 때 원본 신원과
`patch.mjs --check`를 확인하고 새 미수정 guard에 기존 지정 보존·다른 모델 차단 프로브를 적용한다.
공식 원본이 모두 통과하면 은퇴하며, 해시가 다르면 재도출한다. 다른 패치 핀은 바꾸지 않는다.
실제 모델 실행 영수증은 이미 수용됐으며 소스 보존 후속조치에서 반복하지 않는다.

### antigravity-hydrogen-tool-catalog

OpenCodex의 Hydrogen CCA 요청에 자동 추가되는 선택적 tool-catalog 지침만 제외한다.
사용자 지침·메시지·실제 도구 선언·인증·모델·추론·안전 설정은 유지한다.
`patch.mjs --ocx-root <root> --check`와 원장 설치 해시를 확인한다.
업데이트된 공식 원본의 실제 Hydrogen 도구 실행이 성공하면 은퇴한다.
실패하고 원본이 달라졌으면 새 해시·앵커를 도출한다. 알 수 없는 파일에 자동 적용하지 않는다.
정상 재시작은 정확한 PID와 공식 drain 경로를 사용하고 실제 도구 결과로 로드를 검증한다.
2026-11-16 원본 백업은 `.bak-piomo-hydrogen-tool-catalog`이며 관리형 소스는 이 저장소에서 보존한다.
공개 재현 검사는 개인 경로 대신 `OPENCODEX_ROOT`로 검사할 패키지 루트를 받는다.

### hydrogen-summary-tools

정확한 요약 요청 경계에서 확인된 Hydrogen 모델의 불필요한 실행 도구 선언만 제외한다.
native tool call/result, 일반 실행 도구, 다른 모델, 추론·인증·폴백·정식 수용 검사는 그대로 둔다.
SDK와 실제 bundle·session-worker 사본을 함께 검사하고 pins.json 전체 기준 해시가 다르면 재도출한다.
관리 마커 없는 공식 사본 전부가 행동 프로브를 통과할 때만 은퇴한다. anchor 부재는 근거가 아니다.
디스크 적용, 실제 코드 로드, 공식 자동 또는 /compact 수용을 구분한다.
기존 game/host를 강제 종료하지 않는다. 소유 중인 작성창의 안전한 공식 로드 경계를 확인한다.

### permission-readiness

비동기 경로 신원 확인 후 등록되는 권한 요청을 caller가 기다리지 않아 승인창이 생략되는 결함이다.
프리셋·허용·거절을 바꾸지 않고 기존 permission_asked 이벤트 또는 결정 완료를 기다린다.
SDK와 두 bundle사본은 함께 검사한다. 인접 .bak-permission-readiness는 원본 보존 자료다.
업데이트 때 공식 미수정 SDK에 readiness.test.mjs를 PERMISSION_BASELINE=1로 실행한다.
공식본이 비동기 승인창·무UI거절·명시허용·명시거절을 모두 통과하면 은퇴한다.
결함이 남고 정확 anchor가 맞으면 재적용하며, anchor가 다르면 새 버전에 맞춰 도출한다.
기존 프로세스는 옛 클로저를 유지하므로 파일 일치만으로 실사용 복구를 주장하지 않는다.
기존 결과 보존 후 재시작하고 새 자식의 첫 native 파일도구 반환을 확인한다.

### task-owned-work-reclaim-guard (격리 후보만 등록)

현재 미설치·미활성화·미커밋 후보다. 등록 행을 live 적용으로 읽지 않는다.
설치기는 `os.tmpdir()` 아래 명시 disposable marker를 가진 전용 fixture만 받아들인다.
공유 경로 설치·기존 대화 갱신은 별도 승인과 조율 전에는 하지 않는다.

업데이트 때 새 공식 task 소스에 읽기 전용 `patch.mjs --check`를 실행한다.
정확 버전·전체 baseline 해시·여섯 anchor와 결함 재현이 맞으면 reapply 권고,
이미 후보가 있고 역변환 baseline과 행동이 맞으면 keep, 결함이 남지만 버전·해시가
다르면 rederive다. 부분 후보나 예상 밖 시나리오 오류는 needs-review를 우선한다.
공식 소스에 우리 조각이 없고 전체 ownership/control 프로브가 통과한 경우만
독립 검토 후 retire한다. anchor 부재·버전 번호만으로 은퇴하지 않는다.

기존 coordination 기준 해시를 바꾸지 않는다. owned-work 정확 inverse를 먼저,
기존 plan-review inverse를 다음에 적용한 전체 원문의 해시만 기존 값과 비교한다.
이웃 손상은 계속 drift다. adapter 재생성 → plan-review → owned-work 순서로 관리한다.
fixture 검증·등록 완료·디스크 적용·새 process 로드·실제 runtime 수용은 각각 별도다.

### plan-review-convergence (검토 예산·재개·수납·인계 후보)

2026-11-23 구현 후보. 설치·활성화하지 않는다. `patch.mjs`는 격리 패키지 사본에서만 `--check`/적용하고, 실제 소유자 메시지·인계 소비 표면은 `BLOCKED_NO_BOUNDARY`다.

업데이트 때 stock/candidate의 같은 native 케이스를 재생해 `maintenance.mjs`의 `classifyMaintenance`로 `candidate-pass`·`official-conforms-retire-candidate`·`needs-review`를 구분한다. 앵커·대상 해시·근거가 불완전하면 `needs-review`이며 자동 적용·롤백하지 않는다. 공식이 모든 실제 케이스를 충족할 때만 은퇴를 추천한다.

### memory-overlay (R19 → R21 메모리 거래 원복)

원본 글로벌 번들을 직접 고치지 않는다. 다음 업데이트 때:

1. 실제 활성 wrapper·재진입·generation·manifest·의존성 연결과 현재 사용자 설정을 읽고,
   이번 업데이트 백업 범위에 **활성 수정 사본과 선택 경로**도 포함한다.
2. 새 배포 tarball의 실제 구현을 확인한다. PR #10000 병합이나 버전 번호만으로
   포함됐다고 판정하지 않는다. 기준 커밋은 `4406c7776ca6582cc206819fadc1b34a060d4729`
   (2026-10-21 현재 PR head는 `dd86ddb7f9fd919ed4921bca2668c0016be7817e`).
   필요한 동작은 일반 커밋 실패의 거래 경로만 원복, DirtyRepoError 보존,
   기존 no-effective-change·보안 검사 유지, Git literal pathspec 처리다.
3. 공식 배포본에 동등 수정이 있으면 그 배포본에서 같은 회복 시험을 통과시킨 뒤
   새 stock 실행 경로로 전환하고 선택을 해제한다. 소스·이력은 보존하고 행을 은퇴로 갱신한다.
   병합만 됐고 아직 배포되지 않았으면 그대로 유지한다.
4. 없으면 새 배포본을 기준으로 필요한 변경만 새 관리형 사본에 재이식한다.
   옛 minified 심볼명·사본·해시나 R19를 그대로 복사하지 않는다. 기존 도구의 해시 거부는
   정상 보호이므로 값을 바꾸어 우회하지 않는다.
5. 실제 memory 도구와 실제 Git 훅으로 실패 파일 원복·다음 정상 저장, 실패 중 이웃 편집 보존,
   대소문자 별칭·대괄호 경로·기존 검사 유지 여부를 격리 시험한다.
   `build/test-captured/native-scenarios.mjs`(원래 `test/`)는 **그 버전의 소유자를 실제 로드하는지
   확인한 뒤** 재사용한다. 옛 `test/patch.test.mjs`는 R18/5.1.34 전용이므로 새 버전 검사로 오인하지 않는다.
6. 승인된 업데이트 범위 안에서 byte-preserving 설치와 새 wrapper/reentry를 함께 전환한다.
   새 일반 실행에서 수정 소유자 1개, 기존 사용자 확장 로드, 설정 보존, 오류 없는 정상 종료를 확인한다.
   설치됨과 기존 창의 캐시를 구분하고 완전 종료·재실행 조건을 안내한다.
7. 버전 고정·gate·선택 경로를 함께 갱신한다(`stable-500-launcher` 행). stock updater는 실제 Bun 설치를
   유지해야 하며 수정 사본 경로에서 잘못된 npm 대상을 고르지 않게 한다. 글로벌 패키지만 먼저 올린 채
   옛 경로를 남기면 버전 gate가 실행을 거부한다.

이력:
- 2026-10-19: 5.1.38 업데이트에서 위 절차 수행 — generation `memory-rollback-5.1.38-r1`, wrapper R21.
  5.1.38 catch는 업스트림이 stranded-lock 분기(zG→zV)를 추가해 모양이 바뀌었다. 그 분기를 맨 앞에
  보존하고 바인딩(wB=DirtyRepoError, OK, LV)을 재도출했다. 격리 시험은 senpi 2026.10.19 격리 트리
  (`staging/upgrade-5.1.38/scratch-tree`, 환경변수 `MEMORY_ROLLBACK_SENPI_ROOT`)에서 baseline 결함
  재현/patched 회복 PASS. 컷오버 7단계 PASS, 기동 프로브 cmd·reentry PASS(소유자 1개, 67 확장,
  커스텀 11개 전부 로드), 보존 1399파일 drift는 런타임 `state.json` 1건.
  영수증 `C:/Users/USER/.omo-stable-500/staging/upgrade-5.1.38/WORKING.md` + `install/CUTOVER.json`.
- 2026-10-18: 5.1.35에서 같은 절차(2·4·5·6·7) 수행 — generation `memory-rollback-5.1.35-r1`, wrapper R20,
  격리 baseline/patched PASS, 기동 프로브 2종 PASS, 커스텀 804파일 해시 보존.
  영수증 `C:/Users/USER/.omo-stable-500/staging/upgrade-5.1.35/WORKING.md` + `install/CUTOVER.json`.
- 2026-11-23: 5.1.81 업데이트 뒤 절차 수행 — generation `memory-rollback-5.1.81-r1`, wrapper R27.
  새 번들에서 같은 네 지점(`--literal-pathspecs`·catch 순서)을 재도출해 gate·manifest를 재봉인했고,
  검사기 기대값을 5.1.81 실제 바이트로 갱신했다. 역할 백업 런처는 `home/.dori/role-backup-5181`으로
  새로 고정해 프리로드의 엔진 버전 단언도 2026.11.19-5로 맞췄다. 영수증은
  `C:/Users/USER/orca/projects/기타 작업/.omo/evidence/post-upgrade-recovery-20261123/`.
- 최초 설치·복구 기록: `C:/Users/USER/orca/projects/piomo-memory-rollback/MAINTENANCE.md`(5.1.34;
  `evidence/installation.json`, `evidence/FINAL-REPORT.md`), `C:/Users/USER/orca/projects/piomo-memory-rollback-5.1.35/MAINTENANCE.md`.

### stable-500-launcher

`memory-overlay` 7단계와 같이 움직인다. `--strict`의 `pin-consistency`가 실패하면 글로벌 패키지와
wrapper/reentry/manifest 핀이 어긋난 상태다. 캡처 사본을 레인에 되돌려 쓰지 않는다.

### omo-briefing (상황판·짧은 채팅 보고)

연결·현재 세대·사용자 상태를 보존하고 새 엔진의 도구·답글·보고 이벤트 계약을 확인한다.
소스 변경이 필요할 때 제품 저장소의 기존 `npm run check`를 쓴다. 실제 브라우저 표시와 답글 전달은 따로 확인한다.

### omo-herdr-dashboard

실제 현재 세대와 todo/worker/DAG 상태·복구 자료를 보존한다. 새 실행에서 확장 로드와 소유한 시험 pane의
표시를 확인한다. 이전 세대 번호를 재설치하지 않는다.

### omo-oracle-advisor

2026-10-18 설치(generation-000001). 도구 4종(oracle_consult·bind_seed·record_stop·advisor)이 세션에 등록되고
비활성·오류 기록이 없는 것을 확인했다(온디맨드 대기). 연결·세대·정책 파일을 보존하고 새 실행의 로드를 확인한다.

### omo-primary-agents (3-role Atlas routing, generation-000010)

`piomo-primary-agents`의 `dist/`에서 세대 설치(`scripts/install.mjs --agent-dir <agent> --live`)로 반영한다.
이전 세대(`generation-000008`, `generation-000009`)와 사용자 핀(`primary-agents/roster.json`)을 보존하고, `CONTRACT.sha256`과
`dist/` 일치를 확인한다. 업데이트 뒤 새 프로세스 $0 프로브와 격리 TUI에서 4역할·3리드 Tab·`/agent atlas`·
`/ulw-execute` 인계를 확인한다.

### ulw-three-role-skills (r0 user-layer skill overlay)

롤백 번들 `S/`를 수정하지 않고 `custom-layer/ulw-three-role-skills/overlay.mjs`로 `<agent>/skills/ulw-plan`(25파일+영수증)과
`<agent>/skills/ulw-execute`(1파일+영수증)에 r0 오버레이를 적용한다. `S/` 기준 해시가 바뀌면 자동 적용을 중단하고 델타를 재도출한다.
적용 전에는 격리 환경에서 자격 검증(Node/Bun 패리티, 25파일 인벤토리·250 LOC 가드, `$0-spend` 격리 Senpi `r0 > r2` 로더 프로브, 일회용 홈 롤백 리허설)을 통과시키고, 적용 뒤에는 `overlay.mjs --check --target <agent>/skills`와 `check-patches.mjs --strict --json`(`row.trees` 25+1파일 SHA-256)을 확인한다.
구형 Ouroboros 은퇴(Gate A)는 승인 뒤 `custom-layer/ulw-three-role-skills/retire-legacy-ouroboros.mjs --apply --home <home> --live`로 기존 `r0`+영수증·`mcp.json`·`omo.jsonc`·구형 자산(`ouroboros.md`, `ouroboros-plan/`, `planning.db`+사이드카)을 선행 백업·저널 기록한 뒤 수행하고 `--check`로 확인한다(바이너리 삭제 `--purge-binaries --confirm-purge`는 별도 Gate B 승인 후에만 실행하며 보관된 `planning.db`는 유지).
전환 이전의 12파일 `r0`+영수증과 설정·보관 자산으로 되돌리는 이전 `r0` 복원(prior-`r0` restore)은 단순 `overlay.mjs --rollback` 대신 `retire-legacy-ouroboros.mjs --rollback --home <home> --journal <backup>/journal.json`의 동일 디렉터리 원자적 교체로 복원한다(`overlay.mjs --rollback --target <agent>/skills`는 r0 오버레이 전체를 제거하고 번들 `r2`로 복원할 때만 사용).

### settings-guard (설정 유실 경고)

소유자 선택은 **알림만**이다. 보호 키 유실 시 경고·사본 보존, settings.json 자동 복원 금지.
새 엔진의 설정 저장과 충돌하지 않는지 격리 확인하고, 의도한 설정 변경을 덮어쓰지 않는다.

### task-record-publish-retry (작업기록 게시 재시도)

Windows의 작업기록 임시 파일 rename에만 제한된 보정이다. 새 엔진의 저장 경로·임시 파일 규칙·재시도
구현과 대조한다. 공식 보정이 동등하면 이중 적용을 제거하고, 유지하면 대상 오류 재시도·비대상 오류
전달·상한 뒤 오류 전달을 격리 검증한다. 범위를 일반 파일 쓰기로 넓히지 않는다.

### herdr-agent-sidebar-repair (Herdr 세션 연결 보정)

외부 소스 경로까지 보존한다. 엔진 내장 Herdr 확장을 import하므로 새 API·metadata·resume argv·자기 확장
중복 제외를 확인한다. 기존 repair의 PLAN/QA/RESULT 기록을 읽고 공식 수정이 동등하면 중복 보정 제거를 판단한다.

### user-config-selection (사용자 모델·역할·메모리·설정 선택)

현재 사용자 선택과 모델 재정의(컨텍스트·출력 상한·추론 수준 포함)를 보존한다. 파일별 실제 소비자를
확인하고 새 설정 형식·공식 프리셋과 충돌한 항목만 조정한다. 옛 모델 튜닝 TS나 고정 모델 값을 자동
부활시키지 않는다. 인증·사용자 데이터는 원래 위치에 보존하고, 검토 증거·공유 사본에는 내용을 넣지 않는다.
구체적인 설정 값 이력은 이 공개 저장소에 적지 않는다(omo-check 스킬 쪽 로컬 메모).

### omo-compaction-model (요약 모델 실사용)

새 엔진의 `getCompactionModel`이 아직 공급자 소진 때만 설정 모델을 쓰는지 확인한다. 상류가 고쳤으면
은퇴 후보. 유지하면 `ExtensionRunner` `bindCore`/`dispatchEmit`·runner 필드 존재를 확인하고 격리 시험
정상·멈춤·실패 3종, 새 실행의 `agent/logs/omo-compaction-model.jsonl` `session-start`에서 설정 모델을 확인한다.

### coordination-adapters (협업 모드)

모드 3도구는 패키지로 로드되고, 어댑터는 네이티브 엔진 연결용으로 오버레이·전역 `omo-task.js`에 적용된다.
**어댑터가 없으면 도구 호출이 `unsupported_runtime`/`capture_missing`으로 거절된다(실호출 실측) — 핵심 기능
정지**이므로 새 버전에서는 재빌드와 레인 사본 적용이 필수다. 재빌드 때 앵커를 재검증하고 영수증을 갱신한다.

이력:
- 2026-10-18: 5.1.35 업데이트로 전역 파일이 원본으로 교체됨. 레인은 오버레이 사본을 로드하며 어댑터는
  원래 미적용(프로브 `carrierPresent:false`). 재빌드는 상황판 결정 #170 → 소유자 착수
  (`.omo/drafts/coordination-adapter-5135-rebuild.md`).
- 2026-10-19: 새 창 렉의 원인이 이 모드였다. `exposeTools`가 런타임 이벤트마다 `listOwned`(작업 기록 전체
  동기 stat, 1회 112~351ms)를 호출했다. `src/extension.ts`에 1초 목록 재사용을 넣어 설치본 dist를 해시
  보호 교체(9c512cd8→564af63c, 82/82, 영수증
  `C:/Users/USER/orca/projects/기타 작업/.omo/evidence/lag-diag-20261019/LAGFIX-RECEIPT.json`; 봉인 receipt
  인벤토리는 옛 해시라 제거 전 백업 복원 필요).
- 2026-10-19: 5.1.38 재빌드 실적용. VERSION 게이트 2026.10.19, 어댑터 베이스라인 36d98c7a → 후보 2b559bb1을
  오버레이·전역 `omo-task.js` 2곳에 해시 보호 적용, 설치본 dist 564af63c → 25583d00(렉 수리 유지).
  앵커 12개 재도출, 전체 시험 80/82(실패 2건은 baseline 옆 node_modules 누락 → 해당 파일 재시험 5/5),
  acceptance PASS, 임시 사본 적용·제거·재적용 PASS, 새 세션 coordination_* 도구 3개·경고 없음.
  영수증 `C:/Users/USER/orca/projects/piomo-agent-coordination-mod/.omo/evidence/agent-coordination/attempt-5138-rebuild-e1/live-install/LIVE-APPLY-RECEIPT.json`.

### 앵커 패치 (senpi-freeze-fix 등 `patch.mjs`/`probe.mjs`를 가진 행)

각 패치 폴더의 README와 `probe.mjs`가 규칙이다. 새 공식판에서 `probe.mjs`를 먼저 실행해
`defect-present`면 재적용 또는 앵커 재도출, `defect-absent`면 은퇴 검토, `needs-review`면 추측하지 않는다.
senpi 패치는 설치본뿐 아니라 모든 runtime snapshot에 적용돼야 실제로 동작한다.

### task-no-fallback-pkg, early-compaction

2026-11-05 소유자 재확인: 자동 모델 폴백은 비용 보호를 위해 OFF다.
`agent/settings.json`의 `retry.modelFallback`은 `false`를 유지한다.
`"*": []`만으로는 Senpi의 기본 모델별 체인이 꺼지지 않는다.
`architect`, `plan-consultant`, `ouroboros`는 Senpi `retry.fallbackChains`의 지원 키가 아니다.
다른 제품인 oh-my-pi의 역할 기반 예시를 Senpi에 옮기지 않는다.

업데이트·폴백 설정 변경 때 다음 무과금 검사를 실행하고 영수증에 남긴다.

```text
node "C:/Users/USER/orca/projects/기타 작업/.omo/research/fallback-warning-repair-20261105/probe.mjs" live
```

이 검사는 실제 설치 설정의 OFF, 경고 0개, 모델 전환 차단, 실제 로더의 확장 로드,
task 별도 엔진과 기록의 폴백 차단, 동일 모델 재시도 보존을 확인한다.
`live.probe.json`의 `passed:true`와 종료 코드 0을 함께 확인한다.
설치 루트나 엔진 API가 달라져 실패하면 후보를 새 계약으로 재검증한다.
실패를 통과시키려고 모델 폴백을 켜거나 경고를 숨기지 않는다.
역할별 원래 모델 배정은 별도로 보존하고, 이미 실행 중인 창에 반영됐다고 단정하지 않는다.
이는 수동 업데이트 검사이며 설정 자동 복원·예약 감시를 추가하지 않는다.

원장의 은퇴 조건을 따른다. early-compaction은 새 senpi 버전에서 `scripts/mod.mjs`의 자격 확인을
다시 통과해야 유지한다.

early-compaction 재자격 순서(2026-10-22 19-2에서 확인):

1. `PIOMO_SENPI_DIR=<전역 senpi> node scripts/mod.mjs qualify --agent-dir <agent>`
   - 레인 홈에서는 HOME이 달라 senpi를 못 찾으므로 `PIOMO_SENPI_DIR`이 필요하다.
   - QA는 기본으로 협업 모드 main checkout(`piomo-agent-coordination-mod`)을 빌드한다.
     그 checkout이 설치된 협업 모드와 같은 커밋인지 먼저 본다.
   - 협업 모드 포트가 main에 합쳐지기 전이면 `PIOMO_QA_CM_ROOT`로 그 worktree를 가리킨다.
2. 통과하면 `node scripts/mod.mjs install --agent-dir <agent>`로 `qualified.json`을 반영한다(config는 유지된다).
3. `mod.mjs status`가 `active`이고 `qualified_versions`에 새 버전이 있는지 본다.

### cli-anything

제3자 사본이다. 출처(저장소·버전·라이선스)를 기록하기 전에는 `--strict`가 미검증으로 보고한다.
업데이트 때 트리 해시 보존과 새 실행의 명령 등록만 확인한다.

### pr-watch-script

omo-check 스킬은 작업공간 사본을 실행한다. 저장소 사본은 경로를 일반화한 공개용 이식본이며
두 사본의 동작이 같다는 시험은 아직 없다. 한쪽을 고칠 때 다른 쪽이 따라 바뀐다고 가정하지 않는다.

## 4. 별도 패치로 재적용하지 않을 것

- `agent/extensions/diff.js`, `files.js`, `prompt-url-widget.js`, `tps.js`는 설치된 엔진 내장 확장을
  가리키는 host-generated shim이다. 커스텀 원본으로 저장해 옛 엔진 경로에 고정하지 않는다.
  새 엔진에서 존재·로드만 확인한다(`--strict`가 내용으로 식별한다).
- 과거 npm 레인의 네 슬롯, 이전 memory-selector 사본, 없는 `omo-model-tuning.ts`, 과거 GLM 행·옛 모델
  프로필은 역사 기록만으로 자동 복원하지 않는다. 현재 파일·연결·사용자 선택이 있을 때만 관리 대상으로 삼는다.
- pr-watch는 이 원장 전체를 검사하는 스크립트가 아니다. 원장 검사는 `check-patches.mjs --strict`가 한다.
  새 상시 감시·예약·자동 설치는 없다.

## Existing entries: registration-only proposal (night 2026-11-11)

- design-workflow: keep the four source/install mappings in pinned READONLY-1305 evidence; WORKFLOW final lead intake is 024b72ee, not historical f0a6e052. Preserve attribution. No copy, install or reload is authorized.
- dori-google: `susemi-dori/integrations/google-direct`가 원본이다. `docs/google-direct.md`에 따라 9개 파일을 함께 유지하고 구글 로그인, 도리 설정, 메시지 기록은 저장소에 복사하지 않는다. 일반 세션은 모델만, 도리 본체만 `dori_reply`를 사용한다. 갱신 뒤 상황판의 Google 직결 목록과 두 번째 요청을 확인한다. 이전 구글 중계 등록이나 `hydrogen-acp.js`는 복원하지 않는다.
- dori-main-session: preserve existing settings.extensions[1] and 2e079cde disk pin; distinguish D1 placement from settings ownership. D1 post FAIL and current custody UNKNOWN remain. No restart or voice operation is authorized.
- Explicit discovery rows do not imply operational acceptance. Preserve existing rows, failures and strict exit1/3 semantics. F3 qualification against an accepted new baseline is separate; historical exit1 must never be relabelled.

## F3 process policy candidate (G1 only)

`f3-process-policy-direct-wake` is not deployed. Preserve its exact inverse before older managed normalization; never change existing baseline constants. Keep candidate strict PASS separate from full global incomplete/exit3. New failures, changed neighbors or unknown evidence BLOCK. Reapply only exact qualified original; drift requires rederive. Retire only official source without our delta with the complete behavior/negative matrix and independent review. G2/G3/G4/G5 remain separately gated.

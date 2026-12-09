# Plan-review workflow contract (candidate, not installed)

이 문서는 후보의 예산, 수렴, 라운드 프롬프트, 승인, 금지 규칙을 한 번만 기록한다. 설치된 스킬 본문은 수정하지 않으며, 관리 델타와 시험 사본만 이 규칙을 싣는다. `B`는 자동 심사 라운드 예산, `U`는 사용량, `W`는 계획별 장부 키다.

## Budget

- **고정 기본 한도 없음(`B = null`).** `DEFAULT_BUDGET = null`이고, 요청 본문에 명시 한도가 없으면 자동 라운드는 무제한이다. 초안이나 환경변수가 기본 상한을 만들지 않는다.
- 요청 본문의 정수 1~5만 자동 라운드를 제한한다. 인정 표기는 그 요청 자신의 `<user-request>` 본문에 있는 `review_round_limit: N`, `review limit: N`, `검토 한도 N회`이고, 한도는 장부 `firstRequestEventId`가 가리키는 그 요청 안에서만 판정한다. 이후 재언급은 값을 바꾸지 못하며, 같은 요청 본문이 서로 다른 한도 두 개를 적으면 `PRC_BUDGET_AMBIGUOUS`로 거부한다.
- 초안 필드, 프로세스 환경변수, 에이전트 주장은 한도를 바꾸지 못한다. 레거시 장부는 `effectiveBudget()`이 판정한다: `firstRequestLimitSource === 'owner-request'`면 기록된 `B`(1~5), `'default'`면 무제한, 출처 필드가 없으면 기록된 명시 한도는 유지하고 `B:5` 기본값만 무제한으로 본다.
- 사용량 `U`는 예약 시 단조 증가하고 거부로 되돌리지 않는다. 라운드 수, 파일 편집, 새 세션, 에이전트 주장은 `B`를 올리지 못한다.
- 한도가 소진되면 남는 권한은 정지된 라운드와 심사한 계획 SHA에 결속된 수동 예약 1회뿐이다. 이는 예산 리셋이 아니다.
- 상담 역할(`plan-consultant`)은 계획을 읽을 수 있지만 예약, 자동 예산, 라운드 번호를 소비하지 않는다.

## Stop and resume

**수렴(convergence) 규칙.** 진전 판정은 **결속된 심사 응답**의 findings만 쓴다. 즉 예약 라운드의 영수증과 그다음 심사자 영수증이며, 리드 제출은 표시용일 뿐 판정 근거가 아니다. 차단 키는 심사자의 구조화 finding 필드와 그 응답의 마크다운 차단 목록에서만 나오고, 계획 본문 문장·동의어·극성·줄 순서는 비교하지 않는다.

- **계속**: 검증된 닫힘이 하나 이상 생기거나(`CLOSURE_VERIFIED`), 이전에 없던 치명 결함이 새로 검증되면(`NEW_FATAL_BLOCKER`) 다음 라운드를 연다.
- **검증된 닫힘**: 다음 세 조건을 모두 만족해야 그 키가 `closed`가 된다: (a) 심사한 본문 SHA와 다음 응답의 본문 SHA가 다르고, (b) 그 키가 다음 응답 findings에 없고, (c) 다음 응답의 `Resolved: [B<n>]` 표시가 같은 원래 키로 역매핑된다. 하나라도 빠지면 키는 열린 채 남는다.
- **판정 순서**: 영수증·스냅샷·응답 해시·리드 제외 같은 증거 가드를 통과한 뒤 다음 순서로 하나만 고른다: 새로 검증된 차단(`NEW_FATAL_BLOCKER`) -> 재등장·진동(`OSCILLATION`) -> 검증된 닫힘(`CLOSURE_VERIFIED`) -> 미해결 누락(`CLOSURE_OMITTED`) -> 같은 차단(`SAME_BLOCKER`). `NO_STRUCTURED_FINDINGS`는 예약 라운드에 구조화 차단이 하나도 없거나, 다음 응답에 구조화 차단이 없으면서 검증된 닫힘도 없을 때다.
- **정지**: 같은 차단 키만 반복(`SAME_BLOCKER`), 해결 표시 없는 누락(`CLOSURE_OMITTED`), 닫혔다 다시 나타난 키나 이전에 열린 적 있는 키의 재등장(`OSCILLATION`), 다음 심사 결과 없음(`NO_REVIEW_RESULT`, `NO_STRUCTURED_FINDINGS`), 명시 한도 소진, 계획·범위 이탈. 정지는 압축, 목표 재시작, 프로세스 재시작을 넘겨 유지된다.
- **재개**: 정지 리비전마다 수동 재개 1회. 질문은 반려 스냅샷 다이제스트와 라이브 다이제스트로 만들고, 답은 호스트 트랜스크립트 사슬 `ask-user:question -> ask-user:settlement(answered) -> inputSource:"extension" [Answer to question ...]` 또는 호스트가 쓴 deny 행과 소유자 자신의 사용자 메시지에서만 읽는다. 인용된 프레임, 코드 펜스, `no` 답, 질문보다 앞선 옛 답, 에이전트나 환경이 넣은 이벤트 ID는 승인이 아니다. 새 정지 리비전은 새 승인 질문을 받고 이전 승인을 재사용하지 않는다. 같은 정지의 두 번째 재개는 `MANUAL_EXHAUSTED`다.
- SHA 변경만, 리드의 주장, 초안 필드, 허용 플래그는 진전이 아니다. 원인 키는 라운드를 넘어 유지되므로 나중 라운드의 같은 키는 새 결함이 아니라 중복 또는 재등장으로 보고된다.

## Round prompt

- 예약이 성사되면 게이트는 `{ kind: 'force', prompt }`를 반환하고 호스트가 그 프롬프트로 심사자를 띄운다. 예약 없는 심사 호출은 없다. 호스트 자체 거부(deny)는 강제 프롬프트보다 우선하며 그 경우 예약도 남기지 않는다.
- 라운드 위치: R1은 `Round 1: Find execution blockers by reading the plan and its referenced paths.`, R2는 `Round 2: Verify each fix and its immediate consequences before looking for anything new.`, R3+는 `Round N: Verify the earlier fixes first, then check the rest of the plan for new fatal defects.`를 싣는다.
- 차단은 세 조건뿐이다: 계획이 지목한 필수 기존 경로의 파손·부재, IS 행이 todo에 매핑되지 않거나 접근 불가, 실행을 안전하게 막는 치명 모순. 이 세 조건은 항목별 QA 누락을 이유로 반려하라는 지침보다 우선하며, 세 조건 밖 QA 지적은 `## Non-blocking Notes`로만 간다.
- 각 차단항목은 `[B1]`, `[B2]`, ... 안정 ID를 갖는다. R1이 부여하고 이후 라운드는 같은 결함에 같은 ID를 재사용한다. 수정을 확인한 항목은 `Resolved: [B<n>]`로 남긴다. 열린 항목은 `[B<n>] — text` 한 줄씩 최대 20개로 싣고 초과분은 `(+N more)` 한 줄로 줄인다.
- 열린 항목이 없으면 심사자는 `[OKAY]`로 답하고 나머지 관찰을 `## Non-blocking Notes`에 적는다. 이 응답 뒤에는 다음 예약이 생기지 않는다.
- 프롬프트는 계획 본문을 싣지 않는다. 전체 경로는 심사 대상 계획 하나뿐이고, 열린 항목이 다른 `.omo/plans/*.md`를 인용하면 파일명만 남긴다. 본문 재진술 대신 절 이름이나 줄 범위를 인용하라고 지시한다.
- 계획 파일이 45,000 UTF-8 바이트를 넘으면 예약 전에 `PRC_PLAN_TOO_LARGE`로 거부한다. 예약과 예산은 소비되지 않는다.

## Approval and handoff

- 승인은 호스트 영수증으로만 존재한다: 완료된 과제 기록, 첫 판정 줄 `[OKAY]`, 심사자 역할, 부모가 아닌 자식 세션, 종료 이벤트, 동결된 계획 스냅샷 바이트, 그 바이트와 같은 라이브 다이제스트. 심사자 자식 트랜스크립트에는 계획 경로를 읽은 `read` 호출이 있어야 하고 그 결과 바이트 해시가 같은 스냅샷이어야 한다. 없으면 `UNSUPPORTED_BY_HOST`로 닫히며 승인이 아니다. 초안의 `approved` 필드, 옛 채팅 메시지, 에이전트가 쓴 문서, 맨 판정 문자열은 승인이 아니다.
- 승인 조건에는 열린 차단항목 0개가 포함된다. 장부가 결속 응답의 `Resolved`를 반영한 뒤에도 `[B1]`이 열려 있으면 같은 SHA의 `[OKAY]`라도 승인하지 않으며, 게이트와 실행 인계는 같은 조건을 쓴다.
- findings는 결속된 심사 응답에서만 장부와 진전 판정에 쓰인다. 리드 제출 파일 `.omo/plan-review-convergence/lead-submission.json`은 표시용이며 결속 응답을 대체하거나 누락을 메우지 못한다. 소유자 통지 행은 전달 ID, 네 분류, 증거 줄 범위와 다이제스트, 중복의 이전 원인 키를 싣고, 다른 라운드나 다른 계획을 지목한 finding은 현재 통지에서 버린다.
- 인계 카드는 라이브 계획 바이트가 심사한 스냅샷과 같은 동안만 `APPROVED`다. 어긋나면 `UNVERIFIED PLAN_SHA_MISMATCH`이고 실행 명령이나 대상 세션 발사를 내지 않는다.
- 관리 델타는 재고 `Ca`/프롬프트 계약 결정 뒤, `Lk` 반환 전에 돈다. 따라서 재고 거부는 후보 예약을 남기지 않는다. 소유자 통지, findings, 사용량 `U/B`, 최근 자식 ID, 1회 재개 문구는 같은 호스트 상태와 영수증에서 렌더한다.

## Prohibited manipulations

다음은 수렴과 예산을 우회하는 계획·장부 조작이며 금지다. 아래에 이름으로 든 예약 전 거부(`PRC_PLAN_PATH_UNRESOLVED`, `PRC_STATE_UNCONFIGURED`, `PRC_PLAN_BACKUP_PATH`, `PRC_PLAN_UNREADABLE`, `PRC_PLAN_TOO_LARGE`, `PRC_PLAN_CLONE_DETECTED`, `PRC_OWNER_REQUEST_MISSING`, `PRC_BUDGET_INVALID`, `PRC_BUDGET_AMBIGUOUS`, `PRC_KEY_INVALID`, `PRC_DUPLICATE_REQUEST_PLAN`, `PRC_LEDGER_*`)는 `reserve()` 전에 반환하므로 예약과 자동 예산 `U`를 남기지 않는다.

- 계획 경로를 `.bak*`, `.orig*`, `~` 접미사 사본으로 바꿔 심사받기: `PRC_PLAN_BACKUP_PATH`. 경로 추출 전 프롬프트 원문 토큰과 해석된 basename 양쪽에서 판정한다.
- 계획 파일을 지우거나 읽을 수 없게 만들기: 게이트는 계획 바이트를 읽지 못하면 복제 판정보다 먼저 같은 자리에서 `PRC_PLAN_UNREADABLE`로 거부한다.
- 같은 계획 바이트를 다른 slug나 다른 경로로 복제: `PRC_PLAN_CLONE_DETECTED`. 같은 state root의 스냅샷 기록에 같은 계획 바이트 SHA-256이 다른 계획 경로로 이미 있을 때만 이 코드다. 바이트와 제목까지 바꾼 복제는 요청 ID 결속이 `DUPLICATE_REQUEST_PLAN`으로 막는다.
- 장부 직접 편집·삭제·초기화는 금지다. 유효한 최신 장부가 있으면 옆에 `.bak*`가 있어도 그 장부를 이어 쓴다. 장부가 없는데 앵커나 독립 리비전 기록이 남아 있으면 `LEDGER_DELETED`(게이트 `PRC_LEDGER_DELETED`)이고, 장부·앵커·리비전 기록이 모두 없이 state root에 `.bak` 이름만 남은 상태에서 새로 초기화하면 `LEDGER_BACKUP_HISTORY`(게이트 `PRC_LEDGER_BACKUP_HISTORY`)다. 기존 장부의 리비전이 앵커·리비전 기록의 마지막 리비전보다 낮거나, 같은 리비전의 체인·상태 해시가 다르면 `LEDGER_ROLLBACK`(게이트 `PRC_LEDGER_ROLLBACK`)이다.
- 설치 롤백용 코드 백업 디렉터리 `plan-review-convergence.bak-<stamp>`는 편집 전 코드 사본으로, 계획 장부의 `.bak*` 이력과 목적이 다르다. 장부 백업 이력 판정은 state root 안의 `.bak` 이름만 본다.
# Phase bundles

A split request is reviewed by its index path. The index and every linked
same-directory phase are capped at 45,000 bytes. PRC validates their map,
reciprocal links and preservation manifest before reserving a round. The
review snapshot binds the bytes of all members in order. An `[OKAY]` can
become an approval only when the reviewer's child transcript shows a matching
read of each member at its own path. Editing any member invalidates the old
approval; reseal the author's bundle and re-run its preservation check before
requesting review of the new revision.


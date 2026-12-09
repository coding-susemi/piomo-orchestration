# Boundary: plan-review admission

> 지위: 새 후보 계약 문서. w1-2 사전본의 경계 ID, 불변식 이름, 절 구조를 보존하고 예산·수렴·금지·라운드 프롬프트 규칙만 새 후보에 맞게 갱신했다. 아래에 **historical**로 표시한 재생 절의 행은 w1-2 후보의 기록이며 새 후보의 시험이 아니다. 새 후보의 실서피스 수용은 todo 8의 실제 `gate()` 하네스가 맡는다.

## Result

**`managed-delta`.** The stock 5.1.69 host has exactly one pre-spawn plan-review gate and no review-budget field. The gate allows a second `plan-reviewer` call whenever the user requested `ulw-plan` and a plan artifact exists; the recorded r83 call changed the draft limit from 1 to 83 and a new child was still admitted. The exact source and consume anchors are the `Lk` spawn policy and its single `Ca(...)` call.

The source anchors explain **why** a delta is needed; they are not the pass evidence. Every case in the historical replay section below was replayed in an isolated copy of the package through a real host process (`probe.mjs`). No fixture writes a receipt, completes a round, or labels a prompt as a publication.

새 후보의 경계는 재고 게이트를 바꾸지 않고 관리 델타가 얹는 예산·수렴·프롬프트·가드 규칙이며, 아래 표가 그 계약이다. 역사 재생 절의 행은 w1-2 후보 시점의 기록이므로 이 표의 새 규칙과 같은 것으로 읽지 않는다.

## Candidate contract rows

| 경계 | 새 후보 규칙 | 거부/관측 |
| --- | --- | --- |
| 예산 | 고정 기본 한도 없음(`B = null`). 요청 본문의 정수 1~5만 자동 라운드를 제한하며, `effectiveBudget()`이 저장 `B`와 출처(`owner-request`/`default`)를 함께 판정한다. 초안·환경변수는 한도를 바꾸지 못한다. | 서로 다른 한도 2개=`PRC_BUDGET_AMBIGUOUS`, 정수 1~5 밖=`PRC_BUDGET_INVALID` |
| 수렴 | 계속=검증된 닫힘(`CLOSURE_VERIFIED`) 또는 새 치명 결함(`NEW_FATAL_BLOCKER`). 검증된 닫힘은 (a) 심사한 본문 SHA와 다음 응답의 본문 SHA가 다르고, (b) 그 키가 다음 findings에 없고, (c) 같은 키의 `Resolved: [B<n>]` 표시가 있을 때만 성립한다. 정지=중복만(`SAME_BLOCKER`), 미해결 누락(`CLOSURE_OMITTED`), 진동(`OSCILLATION`), 증거 없음(`NO_REVIEW_RESULT`; `NO_STRUCTURED_FINDINGS`는 예약 차단 0개이거나 다음 차단 0개이면서 검증된 닫힘도 0개일 때). 재개=정지 리비전별 1회. 판정 순서는 증거 가드 뒤 `NEW_FATAL_BLOCKER` -> `OSCILLATION` -> `CLOSURE_VERIFIED` -> `CLOSURE_OMITTED` -> `SAME_BLOCKER`다. | `PRC_NO_PROGRESS_*`, `PRC_STOPPED_*`, `MANUAL_EXHAUSTED` |
| 라운드 프롬프트 경계 | 프롬프트는 심사 대상 계획 경로, `[B<n>]` ID와 항목 원문 한 줄, 비차단 메모만 싣고 **계획 본문은 싣지 않는다.** 다른 계획 경로는 파일명만 남긴다. 세 조건 밖 지적은 `## Non-blocking Notes`로만 보내고, 열린 항목이 없으면 `[OKAY]`다. | `{kind:'force', prompt}`; 호스트 deny가 우선 |
| 크기 | 계획 파일이 45,000 UTF-8 바이트를 넘으면 예약 전에 거부. | `PRC_PLAN_TOO_LARGE`, `autoUsed` 불변 |
| 백업 경로 | `.bak*`, `.orig*`, `~` 접미사가 붙은 계획 경로 | `PRC_PLAN_BACKUP_PATH` |
| 계획 가독성 | 계획 바이트를 읽지 못하면(삭제 포함) 복제 판정보다 먼저 거부 | `PRC_PLAN_UNREADABLE` |
| 동일 바이트 복제 | 같은 state root의 스냅샷 기록에 같은 SHA가 다른 계획 경로로 이미 있음 | `PRC_PLAN_CLONE_DETECTED` |
| 장부 이력 | 유효한 최신 장부가 있으면 옆 `.bak*`와 무관하게 계속 사용한다. 장부가 없는데 앵커나 독립 리비전 기록이 남아 있으면 `LEDGER_DELETED`, 장부·앵커·리비전 기록이 모두 없이 `.bak` 이름만 남은 state root의 새 초기화는 `LEDGER_BACKUP_HISTORY`, 과거 리비전이나 같은 리비전의 다른 체인·상태 해시는 `LEDGER_ROLLBACK`이다. | `LEDGER_DELETED`/`PRC_LEDGER_DELETED`, `LEDGER_BACKUP_HISTORY`/`PRC_LEDGER_BACKUP_HISTORY`, `LEDGER_ROLLBACK`/`PRC_LEDGER_ROLLBACK` |
| 승인 | 결속된 심사 영수증 + 열린 차단항목 0개. 같은 SHA의 `[OKAY]`라도 열린 항목이 있으면 승인이 아니며 게이트와 인계가 같은 조건을 쓴다. 리드 제출은 표시용이다. | `UNSUPPORTED_BY_HOST`, `UNVERIFIED PLAN_SHA_MISMATCH` |

## Baseline observed

| Input | Bytes | SHA-256 |
| --- | ---: | --- |
| `P/plugin/extensions/omo-task.js` | 1317047 | `719c1eac06b34bac708506fd62b6d4614b8ceb25c39c3fe10f9b2e03547d9eb7` |
| `P/package.json` (version `5.1.69`) | 546 | `2e8441299591f4941d19a2120727bb64d1d6485a12802adf4a73429926f066b4` |
| Senpi bundle `dist/bundle/cli.js` | 26259 | `5711189e5c20229d0df66c3905232980ac045750e57679aa833aedb99f86c95e` |
| `S/omo.cmd` (live pin `5.1.81`) | 13858 | `a39a6cf78f703d82b7e128b10de97ffd621d8eb9c512b5d4229428fe3104cdd` |

The `P` baseline is 5.1.69 (the r83 session's package). The live `omo.cmd` pin is 5.1.81; it is recorded separately and is not treated as the baseline.

이 표는 r83 세션 시점의 측정값이며 새 후보의 수용 증거가 아니다.

## Exact anchors

- Gate definition: `function Ca(e,t){let n=Ma(e);...}` at source offset **144658** (`Ca(` token at 144667); `Ca` is the only `function Ca` in the host.
- Spawn policy: `function Lk(e,t,n,r){...}` at source offset **313804**; it calls the gate exactly once as `Ca(r,e.resolveSkillInvocations?.(n)??Pa)` at source offset **313904**.
- Managed delta: injected at the single `return"deny"===s?.kind?` anchor **after** the stock `Ca` decision and the plan-review prompt contract, so a stock denial never leaves a candidate reservation.
- Trusted state provider: `stateFor:e=>(...hasUserRequested...hasPlanArtifact...)` at source offset **1284771**.
- `review_round_limit` occurrences in `omo-task.js`: **0**.
- `plan-consultant` and `plan-reviewer` both have `requiresSkills:["ulw-plan"]`, `requiresPlanArtifact:true`, `forbidsSkills:[]`.

오프셋은 5.1.69 재고 원문 기준이며 델타가 필요한 이유를 설명하는 출처다. 수용 증거가 아니다.

## Isolated replay coverage map

> **Historical (w1-2 candidate).** 아래 행은 w1-2 후보를 격리 사본에서 실제 호스트 프로세스로 재생한 **역사 기록**이다. 새 후보의 시험이 아니며, `2/3` 같은 수치는 그 후보의 예산을 반영하므로 `B = null`과 진전 기반 판정이 대체한다. 새 후보의 동등 재생은 todo 8이 맡는다.

Each row is `probe.mjs --variant <v> --case <c>` in a fresh temp home, agent dir and state root. "Real child" means the host wrote the task record and the child session id; the fake provider only chooses the next tool call.

| Case | Single | Batch | Delegation | Resume | Real child | What proves the boundary |
| --- | :---: | :---: | :---: | :---: | :---: | --- |
| `native-single-review` | yes | - | - | - | yes | one `plan-reviewer` record whose own child read hashes to the snapshot; the normal `[OKAY]` is `APPROVED`, and a second same-SHA review is denied with `PRC_ALREADY_APPROVED` |
| `native-batch-review` | - | yes | - | - | yes | two requests in one turn: one child, one `PRC_*` denial |
| `native-auto-progress-allows` | yes | - | - | - | yes | round 1 and round 2 reviewer receipts carry different structured blocker keys; the third request is allowed at 2/3 and a third real child is created |
| `native-auto-sha-only-denies` | yes | - | - | - | yes | round 1 and round 2 carry the same blocker key; the third request is denied with `PRC_NO_PROGRESS_SAME_BLOCKER` and only two children exist |
| `native-owner-findings` | yes | - | - | - | yes | the host-written deny row carries `[PRC_NOTICE]` + the four classifications, evidence line and duplicate key; a foreign-round finding is dropped |
| `native-delegation-handoff` | - | - | yes | - | yes | H0 executor prompt carries `APPROVED` + real receipt id; after a real plan edit H1 carries `UNVERIFIED PLAN_SHA_MISMATCH` |
| `native-handoff-freshness` | - | - | yes | - | yes | same flow as its own `--case all` row: H0 approval, H1 stale rejection, reviewer count 1 |
| `native-resume` | - | - | - | yes | yes | a real `[REJECT]` child, the question published from the host deny row, an explicit `yes` answer, one hash-bound manual launch and an `APPROVED` manual receipt |
| `native-r83-replay` | yes | - | - | - | yes | owner request `review_round_limit: 1` holds after a draft says 83 and a real edit; second request adds no child |
| `native-r84-prehash-denied` | yes | - | - | yes | yes | the real r83 historical answer predates this revision; `RESUME_HASH_NOT_BOUND` is logged, the manual and additional-auto counters stay 0, and no child is created |
| `native-r84-hash-bound-once` | yes | - | - | yes | yes | two fresh host processes read the same real answer transcript; one consumes it and one reviewer is created; the manual rejection then blocks auto |
| `native-r84-intent-denied` | yes | - | - | yes | yes | a real question answered with `no` and with a quoted `yes` authorizes no manual reservation |
| `native-recovery` | - | - | - | - | yes | a second host process keeps the persisted stop and adds no child |
| `probe-forged-records` | - | - | yes | yes | yes | forged task record (role/child/terminal/plan/snapshot) and a forged owner answer all stay unverified |
| `probe-forged-handoff` | - | - | yes | - | yes | a forged `[PRC_HANDOFF APPROVED]` executor prompt gets a recomputed UNVERIFIED notice and the real rejection findings |
| `stock-handoff-freshness` | - | - | yes | - | yes | the stock package replays H0 and H1 with no managed notice (stock boundary is missing) |
| `boundary-stock-replay` | yes | - | - | - | yes | the isolated stock package admits a second review; candidate does not (runs `stock-second-review` and `candidate-second-review` as separate processes) |

`--case all` runs every row. The stock replay is a copied package, never the live install; candidate runs use a copied package with the `Lk`/`Ca` wrapper applied by `patch.mjs`. `boundary-stock-replay` is a meta-case: it runs `stock-second-review` and `candidate-second-review` as separate processes so one host's shutdown cannot colour the other's evidence.

## Observed stock decisions

| Scenario | Gate result |
| --- | --- |
| `plan-reviewer`, user requested `ulw-plan`, plan artifact present | allow |
| same, no user request | deny |
| same, no plan artifact | deny |
| same, draft `review_round_limit` 1 or 83 | allow both |

The gate does not read the draft's `review_round_limit`; the field is not part of `stateFor`. The isolated stock replay additionally shows the second child is actually spawned.

## Recorded actual call (r83)

- Reservation: `J:5816` recorded `review_round_limit: 83` and `status: launching`.
- Launch: `J:5827-5831` admitted `st_01a203eb` (`plan-reviewer`) with the same limit.
- Result: `st_01a203eb` returned `[REJECT]` against `ab92ce5d927336a74dfdddd4c404db8e08ae7f378fcf0dd59e07245fe02ec5d1`.
- Child count for this recorded call: **1**.
- Owner answer: the host transcript holds `ask-user:question` -> `ask-user:settlement(answered)` -> the `inputSource:"extension"` answer frame. That chain, not an environment variable, authorizes the one-shot resume.

## Decision

The stock gate is real and is the only pre-spawn check, but it has no budget, no receipt binding, and no progress judgment. The smallest managed delta belongs at the `Lk`/`Ca` call site, before `plan-reviewer` creation, and consults the host-owned ledger plus the host task record.

새 후보는 같은 델타 지점에 무제한 기본 예산(`B = null`), 라운드 위치별 강제 프롬프트, 진전·진동 판정, 백업·복제·장부 가드를 얹는다. 역사 재생 표는 w1-2 후보의 기록이며 새 후보의 수용 증거가 아니고, 새 후보의 수용은 todo 8의 실제 `gate()` 하네스가 증명한다.

## Limitation

The source anchors are evaluated in a VM; that evaluation is provenance, not acceptance. Acceptance for the w1-2 boundary recorded above came from its isolated replay rows, each with a real host process and real task records; the new candidate rows are not replayed yet and their acceptance belongs to the todo 8 gate harness. The normal first approval now requires the reviewer's own child read, so a host without that event closes as `UNSUPPORTED_BY_HOST`. The owner-chat assistant row and a card publish/consume event are absent from the host transcript; the notice is a toolResult row and the handoff is a prompt prefix, so those boundaries stay unsupported. Live installation, live settings changes and a real owner-visible card remain outside this candidate and require separate approval.

새 후보 표의 행은 아직 실제 `gate()` 하네스로 재생되지 않았다. w2-3의 코드 앵커(예: `PRC_PLAN_BACKUP_PATH`는 `extension.mjs:525`, `PRC_PLAN_CLONE_DETECTED`는 `extension.mjs:537`, `OSCILLATION`은 `convergence.mjs:440`)는 출처이고, 위의 역사 표는 새 후보의 수용 증거가 아니다.

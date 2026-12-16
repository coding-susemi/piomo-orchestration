# D9b — 일시 정지 중 자식 완료 알림 보류

`plugin/extensions/omo-task.js`의 `task-completion` 경로는 조정자가 없으면
`sendMessage(..., {triggerTurn:true, deliverAs:"steer"})`를 호출하고 있으면
enqueue한다. 인접 `task-status`에도 직접 전송 경로가 있다. 목표 자동 계속
검사만으로는 이 깨우기를 막지 못한다.

호스트 세션 큐에서 직접 전송 **및** 조정자 최종 flush 직전에 목표를 다시
읽는다. 완료를 나타내는 상태 알림도 같은 경로를 사용한다. 출처가 자식
완료가 아닌 사용자 입력·취소는 건드리지 않는다.

- `createPausedChildWakeGuard(host, goalId)`는 부모 세션·목표마다 하나다.
  `verifiedCompletion`은 내부 발행 영수증 원장으로 출처, 부모, 소유권,
  task_id, run_epoch, 종료 상태를 확인한 정규 영수증만 돌려준다.
  메시지 본문, `triggerTurn`, 명령 문자열, actor 값으로 승인하지 않는다.
- paused이면 영수증만 보관한다. 턴, steer, 예약 flush를 생성하지 않는다.
  중복 키는 `(parent, goalId, task_id, run_epoch)`다. 활성 상태는 즉시 전송한다.
- 실제 사용자 `/goal resume` 성공 후에만 `onAfterUserResume`을 실행한다.
  전이 직전 목표와 pause revision, 현재 active 목표가 일치하는 묶음을
  한 번의 깨우기로 전달한다. 기존 목표 계속 턴과 합치고 재개 명령 재전송은
  무시한다. revision은 사용량과 독립적인 호스트 상태 버전이다.
- 로컬 참조 구현은 메모리 큐와 동기 publish를 사용한다. 업스트림에서는
  세션 저널에 보류 키와 전달 확인을 기록하고 수신 측에서 같은 키로
  중복을 제거한다. 재시작 시 미확인분만 복원하고 목표 교체 시 격리한다.
  실패한 전송을 전달 완료로 기록하지 않는다.

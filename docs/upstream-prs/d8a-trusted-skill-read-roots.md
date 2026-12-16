# D8a — 광고된 설치 스킬의 읽기만 허용

## 고정 번들 관찰

`dist/bundle/chunks/chunk-B5WEUWZO.js`의 `getBundledResourceRoots()`:

- `getThemesDir()`, `getExportTemplateDir()`, `getInteractiveAssetsDir()`,
  `getDocsPath()`, `getExamplesPath()`, `getImagegenSkillDir()`.
- Node 배포판(`!isBunBinary && !runningFromSource`)은 `getPackageDir()`,
  `getInstallPackageDir()`, `findNodePackageDir(dirname(fileURLToPath(import.meta.url)))`
  추가. Bun 바이너리는 모듈 디렉터리 추가. 내장 확장마다
  `dirname(extension.resolvePackage())` 추가 (`MODULE_NOT_FOUND`만 무시).
- `chunk-AULB5HB6.js`: `getPackageDir()`은 `envValue("PACKAGE_DIR")`,
  `getAgentDir()`은 `envValue("CODING_AGENT_DIR")` 사용. `SENPI_BRAND`의
  `envPrefix`(없으면 브랜드명 대문자), `SENPI`, `PI` 순으로 중복 제거 후
  처음 정의된 값 선택. 기본 후보는 `SENPI_PACKAGE_DIR`, `PI_PACKAGE_DIR`,
  `SENPI_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR`. 설치 경로는
  `resolveInstallPath(packageDir, packageDir)`로 계산한다. 이미지 생성 스킬은
  `resolveShippedAssetDir(IMAGEGEN_SKILL_ASSET)`에서 `SKILL.md`로 확인한다.
  에이전트 전체나 임의의 환경 변수 경로를 스킬 신뢰 목록으로 간주하지 않는다.

## 제안

`parseReadPermission`은 현재 `resolveReadPathWith` → `realpathWithoutOpenWith`
→ 번들 루트 일치 시 `autoApproveAsk`와 `ruleAliases`를 반환하고, 외부 경로에는
`external_directory`를 추가한다. 기존 루트 배열을 넓히지 않는다.

1. 호스트가 신뢰한 설치 매니페스트와 현재 세션에 실제 광고된 스킬의 교집합에서
   개별 스킬 디렉터리의 정규 경로와 파일 ID를 고정한다. 프로젝트 스킬, 모델이
   제출한 경로, 패키지 상위 폴더는 제외한다. 재로드 시 목록을 폐기한다.
2. `read`에만 적용한다. 원본·해석 경로·최종 경로의 `read` 및
   `external_directory` 명시 규칙은 deny > ask > 기본 예외 순서다.
   명시 ask에 `autoApproveAsk`를 적용하지 않는다. 영구 승인, edit, write,
   apply_patch, multiedit, 검색에는 권한을 추가하지 않는다.
3. ADS, 장치 경로, 다중 링크, 디렉터리와 비정규 파일 거부. 실경로의
   구분자 경계 및 볼륨을 확인한다. 루트 핸들 기준으로 열고 Windows에서는
   열린 핸들의 최종 경로와 볼륨·파일 ID까지 대조한다. 동일 핸들에서 읽고
   닫는다. 재개방 금지. 교체·정션 탈출·판정 불가 시 자동 승인하지 않는다.

`custom-layer/probes/d8a-skill-read-probe.mjs`는 오프라인 참조 모델이다.
Node의 realpath/stat/fstat 대조는 업스트림의 원자적 핸들 검사를 대체하지 않는다.

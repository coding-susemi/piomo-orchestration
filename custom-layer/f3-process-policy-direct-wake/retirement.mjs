import { BASELINE_SHA256, classifyText, sha256, transformText } from "./patch.mjs";

export function retirementVerdict(input) {
  if (!input.source || !input.behavior || input.behavior.sourceSha256 !== sha256(input.source)) {
    return { disposition: "needs-review", reason: "Missing, stale or unbound behavior evidence" };
  }
  const state = classifyText(input.source);
  if (state === "pristine" && input.version === "5.1.60" && input.behavior.verdict === "defect-present") {
    return { disposition: "reapply", baselineSha256: BASELINE_SHA256 };
  }
  if (state === "patched") {
    const inverseSha256 = sha256(transformText(input.source, "remove"));
    return input.behavior.verdict === "defect-absent" && input.fullMatrixPassed === true ?
      { disposition: "keep", inverseSha256 } :
      { disposition: "needs-review", reason: "Patched bytes alone are not behavior proof" };
  }
  if (input.behavior.verdict === "defect-present") {
    return { disposition: "rederive", reason: "Defect remains on unqualified source/version; no apply authorized" };
  }
  if (input.behavior.verdict === "defect-absent" && input.officialSourceWithoutOurDelta === true &&
      input.fullMatrixPassed === true && input.negativeRegressionsPassed === true &&
      input.independentReview?.verdict === "APPROVE" &&
      input.independentReview.sourceSha256 === sha256(input.source) && input.independentReview.rawPath) {
    return { disposition: "retire", sourceSha256: sha256(input.source), removalAuthorized: false };
  }
  return { disposition: "needs-review", reason: "No independently accepted official full-matrix evidence" };
}

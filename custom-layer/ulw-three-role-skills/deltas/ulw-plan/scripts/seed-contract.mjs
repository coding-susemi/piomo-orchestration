import { scoreSnapshot } from "./ambiguity.mjs"
import { semanticAcKey } from "./seed-ac.mjs"
import { validateSlug } from "./seed-files.mjs"
import { SeedError, canonicalJson, decodeUtf8, sha256 } from "./seed-json.mjs"
import { validateSnapshot } from "./seed-schema.mjs"
import { parseYaml, renderYaml } from "./seed-yaml.mjs"

export const seedPath = slug => `.omo/drafts/${validateSlug(slug)}.seed.yaml`

function document(slug, snapshot) {
  const score = scoreSnapshot(snapshot)
  if (!score.ready) throw new SeedError(score.blockers[0]?.code ?? "AMBIGUITY_HIGH", "Interview is not ready", score)
  return {
    ...snapshot,
    acceptance_criteria: snapshot.acceptance_criteria.map(ac => ({ ...ac, semantic_ac_key: semanticAcKey(ac) })),
    metadata: {
      version: "1.0.0", interview_id: `ulw-plan:${validateSlug(slug)}`, ambiguity_score: score.gate_score,
      gate_forced: false, generation_mode: "normal", degraded: false, unresolved_slots: [],
    },
  }
}

export function buildSeed(slug, input) {
  return document(slug, validateSnapshot(input))
}

function stale() {
  throw new SeedError("STALE_SEED", "Seed does not match its interview or binding")
}

export function readSeed(slug, bytes) {
  const text = typeof bytes === "string" ? bytes : decodeUtf8(bytes)
  try {
    const { metadata, acceptance_criteria, ...fields } = parseYaml(text)
    if (!Array.isArray(acceptance_criteria)) stale()
    const criteria = acceptance_criteria.map(ac => {
      if (!ac || typeof ac !== "object" || Array.isArray(ac)) stale()
      const { semantic_ac_key, ...criterion } = ac
      return criterion
    })
    const snapshot = validateSnapshot({ ...fields, acceptance_criteria: criteria })
    for (const [i, ac] of snapshot.acceptance_criteria.entries()) {
      if (semanticAcKey(ac) !== acceptance_criteria[i].semantic_ac_key) {
        throw new SeedError("AC_KEY_MISMATCH", `AC${i + 1} semantic key mismatch`)
      }
    }
    const seed = document(slug, snapshot)
    if (!metadata || canonicalJson(metadata) !== canonicalJson(seed.metadata)) stale()
    if (renderYaml(seed) !== text) throw new SeedError("NONCANONICAL_YAML", "Seed bytes are not canonical")
    return { snapshot, seed_sha256: sha256(text), ambiguity_score: metadata.ambiguity_score }
  } catch (error) {
    if (error.name === "YamlError") throw new SeedError("NONCANONICAL_YAML", error.message)
    if (!(error instanceof SeedError) || ["AC_KEY_MISMATCH", "NONCANONICAL_YAML"].includes(error.code)) throw error
    stale()
  }
}

export function verifyBinding(draft, bytes) {
  if (draft.seed_path !== seedPath(draft.slug)) throw new SeedError("SEED_PATH_MISMATCH", "Unexpected Seed path")
  if (bytes === null) throw new SeedError("SEED_MISSING", "Bound Seed is absent")
  if (sha256(bytes) !== draft.seed_sha256) stale()
  const binding = readSeed(draft.slug, bytes)
  if (draft.interview_status !== "sealed" || draft.ambiguity_score !== binding.ambiguity_score ||
      draft.brownfield_opt_in !== binding.snapshot.ulw_interview.brownfield_opt_in ||
      !draft.checkpoint.snapshot || canonicalJson(draft.checkpoint.snapshot) !== canonicalJson(binding.snapshot)) stale()
  return binding
}

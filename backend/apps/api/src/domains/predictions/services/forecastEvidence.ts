// HBPE now stores short names. Older checkpoints used names such as
// hmt_int8.onnx@<mtime> or hmt-v2. An unidentified log must not select a score.
export function familySql(column: 'l.model_version' | 's.model_version'): string {
  const version = `lower(btrim(${column}))`;

  return `COALESCE(
    substring(${version} FROM '^(hmt|logit|b[012])($|[-_@.])'),
    CASE WHEN ${version} ~ '[.](onnx|pt)(@|$)' THEN 'hmt' END
  )`;
}

export const SCORING_METHOD = 'first-eligible-utc-day-completion-v1';

export function decisionEvidence(row: Record<string, unknown>) {
  const data = row.reliability_json as {
    scoring_method?: unknown;
    issued_decision?: { n?: unknown; accuracy?: unknown };
  } | null;
  const scoringMethod = typeof data?.scoring_method === 'string' ? data.scoring_method : null;
  const n = data?.issued_decision?.n;
  const accuracy = data?.issued_decision?.accuracy;
  // Baseline score rows are historical replays. Only the two independently
  // scored issue families can provide evidence of returned decisions.
  const validCount =
    scoringMethod === SCORING_METHOD &&
    (row.model_version === 'logit' || row.model_version === 'hmt') &&
    typeof n === 'number' &&
    Number.isSafeInteger(n) &&
    n >= 0 &&
    typeof row.n_buckets === 'number' &&
    n <= row.n_buckets;
  const valid =
    validCount &&
    n > 0 &&
    typeof accuracy === 'number' &&
    Number.isFinite(accuracy) &&
    accuracy >= 0 &&
    accuracy <= 1;

  return {
    scoringMethod,
    issuedDecisionCount: valid || (validCount && n === 0 && accuracy === null) ? n : null,
    issuedDecisionAgreement: valid ? accuracy : null,
  };
}

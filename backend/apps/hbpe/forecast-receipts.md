# Forecast issuance and decision scoring

A 24-hour forecast can name an activity whose raw probability is below another activity's probability. For example, the logistic model might assign sleep 70% and work 30%, then select work after correcting for the background frequency. If the derived outcome is work, top-1 probability accuracy is 0 and issued decision accuracy is 1 for this slot. The Brier loss remains 0.98. See [the scoring fixture](tests/test_forecast_receipts.py).

## What the sidecar records

* A successful [histogram](src/ci/hbpe/pipeline/histogram_api.py) write returns a new random UUID in `forecast_id`. It identifies one generation of 96 slots, including when the predictions are unchanged. A null ID means the sidecar could not confirm a complete decision record. Continue to show the forecast and omit any claim that this decision was recorded.
* Each bucket carries `predicted_l0` and `decision_policy` alongside raw probabilities. [Inference](src/ci/hbpe/pipeline/inference_engine.py) chooses `argmax-v1` for a direct maximum, or `prior-corrected-v1` for the supervised rule with unit power and the 0.15 floor. A correction can leave the winning label unchanged. Give a changed rule or parameter set a new version and keep previously supported policies readable.
* The [migration](../api/db/postgres/migrations/20261216062451_hbpe_forecast_issuance.sql) appends three nullable columns to the same owner-scoped log. The trigger prevents rewriting a receipt, the original probabilities, owner, model or timing, while allowing actuals to arrive later. The existing deletion and retention path continues to remove whole rows. There is no second copy of the activity stream. Raw decisions are private. Always constrain lookups by the authenticated owner's `user_id` and the target window. A UUID alone confers no access.
* The identifier establishes what the sidecar produced. Proving that a person saw it would require a separate client acknowledgment. The existing model version can identify a family without identifying the exact deployed binary.

## Interpreting a score

[Scoring](src/ci/hbpe/pipeline/scoring.py) writes `scoring_method = first-eligible-utc-day-completion-v1` inside `prediction_score.reliability_json`. Unversioned rows need a separate historical series. Existing top-1, calibration, drift and promotion signals still use raw probabilities. `issued_decision` contains the number of first-issue labeled slots with a known decision, their accuracy, and counts by policy (`n`, `correct`, `different_from_argmax`). The accuracy is null if the denominator is zero. These measures compare with derived labels and cannot establish human-confirmed accuracy.

[The PostgreSQL tests](tests/test_forecast_receipts.py) verify early selection, including when an older writer issued the first forecast and a later refresh carries a receipt. Never infer an older decision from its maximum probability or replace it with a newer decision. Replayed baselines have no issued decisions.

## Reading a forecast in Memory

The authenticated GraphQL `forecast` response exposes `forecastId` and the per-slot `decisionPolicy` alongside the existing `predictedL0` choice and `l0Probs` distribution. Older sidecars can still return forecasts with no ID or policy. The live strip and heatmap use the explicit choice when available. A live response alone does not prove that the choice was recorded.

The [history service](../api/src/domains/predictions/services/ForecastHistoryService.ts) reads only the caller’s records. `forecastHistory(days: 5, modelFamily: "logit")` selects the first eligible forecast for each slot of each completed UTC day for that family. Without the optional family, callers get the first eligible logged forecast across families. In history, the older field `predictedL0` is a probability list. The new field `issuedL0` is the recorded choice, or null for absent or unsupported evidence. `issuedAt`, `modelFamily`, `forecastId` and `decisionPolicy` provide provenance.

The [Forecast page](../../../frontend/apps/web/src/pages/ForecastPage/ForecastPage.tsx) filters history and scores to the current family. The grid counts only visible slots with a known choice and inferred label. On a local clock change, the earlier of two slots at the same clock time is visible. The nightly score covers its full UTC window, so its denominator can differ from the visible grid. The agreement card reports the separate denominators for raw top-1 agreement and issued choices. A legacy score is marked as probability only. An unrecognized scoring method suppresses agreement and drift until the client supports it. A replay score stays labeled as a replay.

## Correcting observed outcomes

Backfill rechecks recent elapsed targets, including those with all three labels already filled. For each owner, UTC date and slot with an eligible L0 observation, it updates only changed outcome fields. An updated L0 can have no L1 or L2. The issued probabilities, decision, policy, timing, receipt ID and previously published score snapshots stay unchanged.

A pending row in `hbpe.reserialize_days` keeps that owner's date out of backfill, scoring and baseline replay. Elapsed predictions still count toward each coverage denominator. This rule requires the queue migration. Each query sees its own database snapshot. Previously filled outcomes remain stored during a rewrite, so each reader needs its own check. The [history API](../api/src/domains/predictions/forecast-history.md) checks the queue when projecting an outcome. If a rewrite is consumed before new observations are applied, earlier stored labels can still reappear.

Missing L0 tokens alone do not prove a deletion. For a reliable withdrawal path, record a completed source-read revision per owner and UTC day in the same transaction as token replacement, including empty days. Use that revision to invalidate any outcomes whose slots disappeared, refresh affected targets beyond the normal 14-day lookback, and release the queue entry only after reconciliation. Record the revision and correction time with later scores so they can be distinguished from previous scores. Do not store copies of withdrawn labels. Until then, an older label may remain after an empty rewrite or between queue drain and the next backfill.

## Rollout and rollback

1. Validate the migration on a staging TimescaleDB hypertable, with existing chunks and the production retention configuration. The migration takes schema locks and uses a five-second lock timeout. If it times out, retry after maintenance drains.
2. Apply the additive migration before the new sidecar when possible. [The per-transaction check](src/ci/hbpe/pipeline/forecast_receipts.py) also permits a sidecar-first upgrade. It retains probability-only logging on the previous schema. Older writers can continue omitting the new columns.
3. In staging, generate two forecasts for one synthetic owner. Check distinct IDs, 96 slots per ID and exact agreement with each returned label. Verify the same request under another owner cannot select those rows. Re-run the scoring fixture after adding late outcomes.
4. Deploy the GraphQL server before the new web query. An older GraphQL schema cannot validate the added fields. Verify that a prior-corrected work forecast with higher sleep probability has no ring for an inferred work label and that a legacy choice is excluded.
5. For ordinary rollback, revert the web client before the GraphQL server. Revert the sidecar independently and leave the nullable columns in place. A schema downgrade drops the three columns and irreversibly loses issuance evidence. Probability vectors and actuals remain.

From the repository root, run `python -m pytest -q backend/apps/hbpe/tests/test_forecast_receipts.py backend/apps/hbpe/tests/test_scoring_postgres.py` in the project environment. Set `HBPE_TEST_PG_SOCKET` to a disposable local PostgreSQL socket directory. The tests use temporary objects and cover both migration directions, a non-UTC database session, owner isolation, refreshes and failed writes. Ordinary PostgreSQL does not exercise TimescaleDB chunk propagation.

Run the API tests with `MEMORY_TEST_DATABASE_URL` set to a disposable PostgreSQL instance and `CI_REQUIRE_DB=1`. Use `yarn workspace @ci/be-api test --runInBand ForecastHistoryService.integration CalibrationService.integration ForecastResolver.horizon` and `yarn workspace @ci/fe-web test --maxWorkers=1 src/pages/ForecastPage`. The API integration tests use connection-local temporary tables.

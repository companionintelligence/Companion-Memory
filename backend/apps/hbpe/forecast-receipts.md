# Forecast issuance and decision scoring

A 24-hour forecast can name an activity whose raw probability is below another activity's probability. For example, the logistic model might assign sleep 70% and work 30%, then select work after correcting for the background frequency. If the derived outcome is work, top-1 probability accuracy is 0 and issued decision accuracy is 1 for this slot. The Brier loss remains 0.98. See [the scoring fixture](tests/test_forecast_receipts.py).

## What the sidecar records

* A successful [histogram](src/ci/hbpe/pipeline/histogram_api.py) write returns a new random UUID in `forecast_id`. It identifies one generation of 96 slots, including when the predictions are unchanged. A null ID means the sidecar could not confirm a complete decision record. Continue to show the forecast and omit any claim that this decision was recorded.
* Each bucket carries `predicted_l0` and `decision_policy` alongside raw probabilities. [Inference](src/ci/hbpe/pipeline/inference_engine.py) chooses `argmax-v1` for a direct maximum, or `prior-corrected-v1` for the supervised rule with unit power and the 0.15 floor. A correction can leave the winning label unchanged. Give a changed rule or parameter set a new version and keep previously supported policies readable.
* The [migration](../api/db/postgres/migrations/20261216062451_hbpe_forecast_issuance.sql) appends three nullable columns to the same owner-scoped log. The trigger prevents rewriting a receipt, the original probabilities, owner, model or timing, while allowing actuals to arrive later. The existing deletion and retention path continues to remove whole rows. There is no second copy of the activity stream. Raw decisions are private. Always constrain lookups by the authenticated owner's `user_id` and the target window. A UUID alone confers no access.
* The identifier establishes what the sidecar produced. Proving that a person saw it would require a separate client acknowledgment. The public GraphQL client, user interface and model artifact fingerprinting are outside this change. The existing model version can identify a family without identifying the exact deployed binary.

## Interpreting a score

[Scoring](src/ci/hbpe/pipeline/scoring.py) writes `scoring_method = first-eligible-utc-day-completion-v1` inside `prediction_score.reliability_json`. Unversioned rows need a separate historical series. Existing top-1, calibration, drift and promotion signals still use raw probabilities. `issued_decision` contains the number of first-issue labeled slots with a known decision, their accuracy, and counts by policy (`n`, `correct`, `different_from_argmax`). The accuracy is null if the denominator is zero. These measures compare with derived labels and cannot establish human-confirmed accuracy.

[The PostgreSQL tests](tests/test_forecast_receipts.py) verify early selection, including when an older writer issued the first forecast and a later refresh carries a receipt. Never infer an older decision from its maximum probability or replace it with a newer decision. Replayed baselines have no issued decisions.

## Rollout and rollback

1. Validate the migration on a staging TimescaleDB hypertable, with existing chunks and the production retention configuration. The migration takes schema locks and uses a five-second lock timeout. If it times out, retry after maintenance drains.
2. Apply the additive migration before the new sidecar when possible. [The per-transaction check](src/ci/hbpe/pipeline/forecast_receipts.py) also permits a sidecar-first upgrade. It retains probability-only logging on the previous schema. Older writers can continue omitting the new columns.
3. In staging, generate two forecasts for one synthetic owner. Check distinct IDs, 96 slots per ID and exact agreement with each returned label. Verify the same request under another owner cannot select those rows. Re-run the scoring fixture after adding late outcomes.
4. For ordinary rollback, revert the sidecar and leave the nullable columns in place. A schema downgrade drops the three columns and irreversibly loses issuance evidence. Probability vectors and actuals remain.

From the repository root, run `python -m pytest -q backend/apps/hbpe/tests/test_forecast_receipts.py backend/apps/hbpe/tests/test_scoring_postgres.py` in the project environment. Set `HBPE_TEST_PG_SOCKET` to a disposable local PostgreSQL socket directory. The tests use temporary objects and cover both migration directions, a non-UTC database session, owner isolation, refreshes and failed writes. Ordinary PostgreSQL does not exercise TimescaleDB chunk propagation.

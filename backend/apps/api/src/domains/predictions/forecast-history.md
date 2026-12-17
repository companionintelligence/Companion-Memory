# Forecast history and pending corrections

The GraphQL `forecastHistory` resolver uses the authenticated caller, the existing HBPE feature gate and an optional model family. The [history reader](services/ForecastHistoryService.ts) selects the first eligible prediction before checking the outcome. Both recent history and single-date reads use the UTC target day, including in non-UTC database sessions.

If that owner and target date are in `hbpe.reserialize_days`, the database returns `actualL0` as null. Keep the bucket visible. Null means there is no usable observed label for comparison. It must count as neither agreement nor disagreement. The original probabilities, decision, policy, model family, issue time and receipt ID are preserved when available. No queue reason, source identifier or correction state is exposed.

The API needs read access to the queue's `user_id` and `date` columns. A catalog check lets older installations and restricted roles continue to see predictions without disclosing outcomes when the queue is absent, unreadable or filtered by row security. Receipt columns remain optional. Queue membership is checked in the prediction query itself. No additional GraphQL fields, grants, migrations or data writes are required.

This guard ends when the queue entry disappears. It cannot establish that an old observation was withdrawn after an empty rewrite or that a follow-up backfill has finished. A complete fix for those cases requires marking outcomes invalid until reconciliation is confirmed. Previously recorded scores and already cached client responses are unchanged.

Run the [database tests](services/__tests__/ForecastHistoryService.integration.test.ts) with `MEMORY_TEST_DATABASE_URL` pointing at disposable PostgreSQL and `CI_REQUIRE_DB=1`. They use connection-local temporary tables and roll back each test. The resolver test `ForecastResolver.horizon` checks caller and family forwarding.

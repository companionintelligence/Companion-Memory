# Forecast history and pending corrections

The GraphQL `forecastHistory` resolver uses the authenticated caller, the existing HBPE feature gate and an optional model family. The [history reader](services/ForecastHistoryService.ts) selects the first eligible prediction before checking the outcome. Both recent history and single-date reads use the UTC target day, including in non-UTC database sessions.

If that owner and target date are in `hbpe.reserialize_days`, the database returns `actualL0` as null. Keep the bucket visible. Null means there is no usable observed label for comparison. It must count as neither agreement nor disagreement. The original probabilities, decision, policy, model family, issue time and receipt ID are preserved when available. No queue reason, source identifier or correction state is exposed.

The API needs read access to the queue's `user_id` and `date` columns. A catalog check lets older installations and restricted roles continue to see predictions without disclosing outcomes when the queue is absent, unreadable or filtered by row security. Receipt columns remain optional. Queue membership is checked in the prediction query itself. No additional GraphQL fields, grants, migrations or data writes are required.

This guard ends when the queue entry disappears. It cannot establish that an old observation was withdrawn after an empty rewrite or that a follow-up backfill has finished. A complete fix for those cases requires marking outcomes invalid until reconciliation is confirmed. Previously recorded scores and already cached client responses are unchanged.

Run the [database tests](services/__tests__/ForecastHistoryService.integration.test.ts) with `MEMORY_TEST_DATABASE_URL` pointing at disposable PostgreSQL and `CI_REQUIRE_DB=1`. They use connection-local temporary tables and roll back each test. The resolver test `ForecastResolver.horizon` checks caller and family forwarding.

## Seven-day comparison and feedback

The personal Forecast review uses the first eligible issue for each completed UTC day. It compares a binary WORK versus other known labels decision against retrospective machine labels, with the same weekday and UTC quarter-hour from the previous week as the routine baseline. Unknown, unsupported or missing labels and unmatched slots stay out of every score. Coverage reports scored slots over issued slots. A calendar-only comparison is optional and treats timed bookings recorded before issue as work. Missing calendar evidence or an ambiguous edit makes that comparison unavailable. A current event table cannot reproduce every historical edit or deletion.

Owner ratings are separate from these machine comparisons. The latest eligible forecast receipt can receive one current vote. Replacing it changes the counts. The assistant permission remains an explicit choice regardless of the displayed result. The comparison does not demonstrate that a particular prompt was seen or that it improved an outcome.

Regression tests cover [matched slots and sparse evidence](services/__tests__/forecastComparison.test.ts) and [owner-only feedback](controllers/__tests__/ForecastControlsController.test.ts). See [owner controls and restore precautions](../../../../hbpe/training-inputs.md) before bringing a restored system online.

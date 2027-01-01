# Training evidence and stale days

## Owner controls and upgrades

The signed-in web Forecast page lets each owner pause forecasts, turn model training and assistant use on separately, hide next places or metric forecasts, and opt into the calendar comparison. API keys cannot grant these permissions or submit a rating. Existing workspace flags remain in place. There was no individual forecasting permission in the old schema. Both new and existing accounts start with training, assistant use and calendar comparison off. A settings change updates only the named fields. A pause keeps previous individual choices and existing checkpoints for later resumption.

Apply the API migration before starting the updated API and HBPE worker. Stop older workers during the upgrade. A pause or training opt-out advances that owner's generation. The dispatcher discards jobs from earlier generations, including old jobs without a generation. A running trainer can finish computing, but must recheck the owner and input generation before publishing. This does not erase previous artifacts or retract information already shared. The review records the latest receiving surface and time, without recording a prompt or verifying that a suggestion was shown.

[GraphQL forecast client tests](../api/src/domains/graphql/interceptors/__tests__/ForecastClientInterceptor.test.ts) cover the extra consent check for API clients. Session access and full signed-in device keys retain personal timeline access. Other keys need assistant permission even with empty scopes. A forecast permission does not expand a key’s route scopes or let a read-only client perform mutations.

Regression coverage includes [owner isolation and partial updates](../api/src/common/feature/services/__tests__/ForecastAccessService.test.ts), [dispatch after a pause](../api/src/domains/python-functions/__tests__/PythonFunctionDispatchListener.test.ts), [publication after changes](tests/test_training_inputs.py), and [signed-in controls](../../../frontend/apps/web/src/pages/ForecastPage/ForecastControls.test.tsx).

### Restoring an older backup

A database backup can restore old permissions and undo a later pause or opt-out, just as it can bring back deleted records. Keep workers stopped and agents disconnected. After restoring and applying migrations, reapply subsequent deletions and owner choices **offline**, before restarting workers or reconnecting agents. For each affected owner merge only their changed settings into `ci.users.forecast_preferences` and advance their `forecast_generation` past any queued generation. Remove stale queued work for that owner if its generation cannot be verified. When current consent cannot be confirmed, keep the affected owner paused with training and assistant use disabled until they confirm. Check that unrelated owners retain their own settings. Verify the restored checkpoints separately before use.

## Automatic HMT rebuilds

A day can still have token rows after its source was edited, delayed or deleted. The API or ingester must invalidate the affected owner's date in `hbpe.reserialize_days`. The trainer excludes that date from split selection, individual reads and the inputs to weekly and prior-year rollups. Queue entries for other owners or dates without rows have no effect on the split. The normal minimum remains 16 eligible dates, including 14 held out for testing.

A queued day requires a complete source read. If the serializer returns zero, the drain checks whether any old rows remain. It can clear a truly empty day. An incomplete day with stale rows stays excluded until a successful retry. During migration skew, raw serialization can continue, while training and rollup reads require the queue table.

Before fitting, the worker records a digest of each selected day's row IDs and model inputs in memory. Publication checks those same dates again under the checkpoint directory lock. A pending rewrite, deleted day, in-place edit or completed rewrite aborts the candidate. Even an identical replacement has fresh row IDs. The previous generation and adapter remain in place. Extra dates arriving after selection do not change the holdout. The nightly adapter applies this check to its single training day.

## Portable training jobs

Use the dataset exporter CLI for DB-backed exports. It rechecks the selected dates before replacing an export. Supply the original manifest and JSONL together to the headless runner. The runner verifies the owner declaration, day and token counts, and SHA-256 of the bytes it actually consumes. Use an empty artifact directory for each job. The headless vocabulary comes from training rows only. A job with a missing owner, an old partial manifest, or an MPS manifest missing the dataset owner needs a fresh export.

## What this evidence covers

- This checks the state visible at the final database read. Database changes and the filesystem pointer update are separate operations.
- The check depends on correct source invalidation and serialization. It does not establish permission for an individual source or trace every label, cluster or model back to it.
- A failed rebuild preserves the last working generation. It cannot certify that generation for rollback after a deletion. Prior artifacts, live inference caches and exported copies still require separate withdrawal and lineage controls.
- An offline manifest verifies file consistency. Its issuer and any subsequent revocations require separate verification. The paired evaluator still relies on the supplied eligibility evidence.

## Verification

Run `python -m pytest backend/apps/hbpe/tests/test_training_inputs.py backend/apps/hbpe/tests/test_reserialize_queue.py backend/apps/hbpe/tests/test_checkpoint_bundle.py backend/apps/hbpe/tests/test_export_training_dataset.py` from the repository root. Set `HBPE_TEST_PG_SOCKET` to a disposable PostgreSQL server's absolute local socket directory to include the SQL cases. They use temporary tables and roll back all writes. The fixtures cover two owners on the same date, a large mostly empty queue, incomplete reads and changes during a fit.

# Training evidence and stale days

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

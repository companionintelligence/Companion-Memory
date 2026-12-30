# `ci.hbpe.evaluation` — offline walk-forward forecaster evaluation

Measures any next-day L0 forecaster against the baselines, on history, without
deploying it.

## Why this exists

`pipeline/baselines.py` already scores B0/B1/B2 walk-forward, but only against
`hbpe.prediction_log` — actuals that exist solely for days a forecast was
*served* and later backfilled. That is the right source for monitoring what is
live, and useless for deciding what to build: a candidate forecaster has no log
rows, and history predating the first served forecast is invisible.

This package derives history *and* actuals from `hbpe.token_stream`, the same
table `occupancy_counts` fits on. Every day in the corpus becomes an evaluation
day, and a forecaster can be scored before a line of serving code is written.

## Running it

```bash
python -m ci.hbpe.evaluation --list-users          # which users have a corpus
python -m ci.hbpe.evaluation --user <uuid>
python -m ci.hbpe.evaluation --user <uuid> --dense # score all 96 buckets, not
                                                   # only the occupied ones
python -m ci.hbpe.evaluation --user <uuid> --with-hmt --json
```

`--use-rhythm` (with `--dense`) fills the onboarding-declared sleep window
with SLEEP instead of the flat filler — see `rhythm.py`. On the corpus this was
built against it gave SLEEP 1,968 rows of real support where it had none, and
cut the meaningless filler from 97.5% of buckets to 70.5%.

`--baselines-only` drops the candidate rows; `--with-schedule` adds the
calendar reader (read `schedule.py` first, it is near-circular on a
calendar-derived corpus); `--candidate <name>` chooses which row the D3
verdict is reported for.

`--list-users` reports days, rows and date range per user, longest history
first, so picking a UUID does not need a separate psql session.

`--with-hmt` adds the deployed transformer; it needs a checkpoint and pulls in
ONNX/torch. Everything else runs on numpy alone.

```python
from ci.hbpe.evaluation import walk_forward, render
from ci.hbpe.pipeline.baselines import fetch_occupancy_rows

print(render(walk_forward(fetch_occupancy_rows(user_id)), candidate="hmt"))
```

## Adding a forecaster

Implement `Forecaster` — `name`, and `forecast(history, target_date, fit)`
returning `(n_buckets, 8)` over `L0_CLASSES` order:

```python
class MyForecaster:
    name = "mine"

    def forecast(self, history, target_date, fit):
        return ...  # (96, 8), rows summing to 1
```

`history` is already filtered to rows strictly before `target_date`, so leaking
future data requires fabricating it rather than forgetting a cutoff. `fit` is
the shared `occupancy_counts` result for the day — a cache computed once and
handed to every forecaster, carrying nothing that is not already in `history`;
ignore it freely.

Outputs are validated per day for shape, finiteness and normalisation, and a
violation raises rather than quietly corrupting a Brier score.

## Reading the table

Scores come from `pipeline.scoring.score_predictions` — the same Brier / top-1 /
ECE / per-class-recall path that writes `hbpe.prediction_score` — so a number
here is directly comparable to a number in production.

`D3 serve gate:` applies `serve.pick_served_model` to the candidate's own
metrics and reports `CLEARS` or `BENCHED`. That is the rule that actually
governs deployment; prefer it to whichever metric happens to flatter a model.

The gate reads Brier with ECE as a constraint. It used to lead on top-1, which
rewarded majority-class collapse — see `pipeline/serve.py`. Note that a proper
scoring rule is still not immune to a 97% imbalance: a class-weighted model
that lifts macro-R from 0.60 to 0.80 is *deliberately* miscalibrated and the
gate benches it, correctly. Reweighting is a decision-rule change wearing a
model's clothes; fit unweighted, then choose the operating point separately.

### Occupancy, and why `--dense` changes the question

Without `--dense` only buckets carrying a token are scored. On a corpus at 2.6%
occupancy that means roughly two buckets a day out of 96, and the question
being asked is "given that something was recorded here, which class was it?".
A forecast nobody can act on. `--dense` labels every bucket, filling gaps with
`--background` (default `UNKNOWN`), so the question becomes "what is happening
at 15:00 tomorrow?".

Both runs are worth having, because the dominant class flips between them and
takes the aggregate metrics with it. Sparse is ~41% WORK; densified is ~97%
filler. Top-1 and Brier are both dominated by whichever class that is, so the
table leads with **macro-R** — mean per-class recall over classes with support,
excluding the filler. A forecaster answering the dominant class everywhere
scores 0.99 top-1 and a near-zero Brier on a densified run, and macro-R 0.000.
That combination is exactly what B0, B2 and the old smoother post.

`UNKNOWN` as filler is a proxy, not a synonym — it already means "the labeler
could not tell". After densifying, `UNKNOWN` recall is not interpretable. Every
other class stays clean.

### Two traps this harness exposes

**Top-1 is inflated for flat forecasters.** `scoring.argmax_class` breaks ties
by `L0_CLASSES` order, whose first entry is `WORK`. A model that has learned
nothing therefore "predicts" WORK everywhere and collects the WORK base rate —
around 45% on typical corpora, and WORK is already the plurality class in the
seed data. Since top-1 is the D3 gate's primary branch, a degenerate forecaster
clears a surprisingly high bar. This is why `uniform` is a permanent row: the
table always shows what nothing scores, and any candidate near that line has
learned nothing regardless of how impressive its top-1 looks.

**B1 is under-confident, not inaccurate.** Slicing by day-of-week gives B1 seven
times fewer counts per cell than B0, and `hmm.LAPLACE = 1.0` smooths a thin cell
hard. B1 routinely posts the best top-1 and a markedly worse Brier and ECE than
B0. A candidate that beats B1 on Brier/ECE while losing on top-1 has not
necessarily beaten it at forecasting — it may only be better calibrated. Read
all three columns.

## Files

| file | role |
|---|---|
| `corpus.py` | token-stream slicing; history/actuals extraction, eligibility |
| `forecaster.py` | the `Forecaster` protocol, `DayFit`, and reference models |
| `walkforward.py` | the loop, leakage guard, output validation, D3 verdict |
| `report.py` | text rendering |
| `hmt.py` | adapter for the deployed transformer (ONNX + DB; imported separately) |
| `pipeline/shrinkage.py` | recency-weighted hierarchical shrinkage; balanced transitions |
| `pipeline/supervised.py` | multinomial logistic head over per-bucket features |
| `schedule.py` | tomorrow's calendar as an input (read its caveat) |
| `pipeline/rhythm.py` | the onboarding-declared wake/sleep window as a densification prior |
| `__main__.py` | CLI |

## Known limitation

Every forecaster except `hmt` is handed a pre-filtered history and structurally
cannot see the future. `HmtForecaster` cannot be constrained that way:
`InferenceEngine` fetches its own occupancy rows and manages the cutoff
internally via `as_of`. Its window loop reads `as_of - (i + 1)` days, so it is
correct as written — but that is a property of the engine, verified by reading
it, not one this harness enforces.

## Compare frozen forecasts on matching targets

The historical replay above filters by event date. It cannot tell when a backdated
import arrived. The separate [paired report](paired.py) compares two already
recorded forecasts and replays simple references using timestamped evidence.
It reads a JSON snapshot from standard input and writes aggregate JSON. It has
no database query, scheduler, training step or model activation.

```bash
python -m ci.hbpe.evaluation.paired < snapshot.json
python -c 'import json; from ci.hbpe.evaluation.paired import Study; print(json.dumps(Study.model_json_schema(), indent=2))'
```

Use the synthetic [fixture and CLI checks](../../../../tests/test_paired.py)
as the input example. A snapshot has one owner UUID, an inclusive UTC start
date, a timezone-aware `as_of` instant, an `issues` list and a `labels` list.
Only days ending by `as_of` enter the study.

* Capture the candidate and incumbent forecasts before each target day. Pin
  one SHA-256 artifact digest per role. Each issue needs a unique forecast
  UUID, owner, role, midnight UTC `horizon_start`, `predicted_at` in the
  preceding UTC day and the shared `input_cutoff`. Include the latest actual
  availability time of any input, including the model artifact. It must
  precede or equal the cutoff, which must precede or equal issuance. Affirm
  `inputs_eligible` only after checking the source permissions. Record raw
  L0 probabilities for each predicted slot and retain the actual decision and
  policy if known. Omit abstained slots.
* Supply one canonical label per owner, date and 15-minute UTC slot, including
  pre-study history for replay. Record when it became available. Exact replays
  collapse, conflicting records fail. Only eligible observed and inferred
  labels available by the cutoff contribute to historical fits. The report
  skips UNKNOWN, declared, corrected and imputed labels. An outcome must be
  available by `as_of` and cannot predate its slot's end.
* The earliest issue for each role and day wins before matching, with UUID as
  tie-breaker. A later refresh cannot fill a missing prediction. All seven
  rows share the same labeled slots. Yesterday and seven days ago use the
  exact calendar date and a uniform distribution for gaps. B0, B1 and B2 use
  the usual occupancy fit. Each table's `exact_lag_support` counts matches where
  the exact earlier slot was available and eligible. Subtract from
  `matched_slots` to count uniform fallbacks. Only known issued decisions contribute to decision
  accuracy. Inferred targets have a separate diagnostic table.

Only observed targets count toward the review screen. It requires 500 matched
slots over at least 28 days, four examples of each weekday and no unpaired
eligible observations. Either lag relying entirely on fallback holds the
comparison. Inspect partial support before interpreting any gain. Each day contributes one mean Brier difference. The
one-sided upper 95% bound resamples whole Monday-to-Sunday UTC groups in 2,000
seeded draws. It is unavailable below four groups. An improvement must clear
the Brier margin against each reference, keep the upper bound below zero
and stay within the ECE tolerance in [serve.py](../pipeline/serve.py).
Class recall, calibration and issued-choice agreement are slot-weighted.

A `hold` result lists gaps. Even a `needs_independent_review` result cannot
authorize promotion. Review slice support, permissions, actual artifact and
input lineage, holdout independence, coverage of unlabeled times and rollback
separately. The report checks supplied assertions and cannot establish their
truth or verify that the underlying collection was prospective. Legacy logs
lack the required eligibility, artifact and availability evidence. Never fill
these fields from guesses. Keep snapshots and aggregate reports private.

# HBPE landing — paper as contract, appliance as product

>
> Status: **landed.** `feat/hbpe-landing` merged to `main` on 2026-08-17 as
> [#2045](https://github.com/companionintelligence/CI-Server/pull/2045)
> (`f4f058942`); verified an ancestor of `main` on 2026-08-19. D1–D5 below are
> shipped, not proposed: the kernel, the daypart HMM, the B0/B1/B2 baselines and
> the D3 serve gate all exist under `backend/apps/hbpe/src/ci/hbpe/pipeline/`,
> and the gated HMT math (`hierarchical_src_mask`) is in `model/transformer.py`.
> Paper: CI-HBPE-SUMMARY-001 v1.0 (2026-03-16). Capacity redesign (15-min
> buckets, static labeler, seasonal) stays in
> [scratch1-bdc/hbpe-data-rich-redesign.md](../scratch1-bdc/hbpe-data-rich-redesign.md)
> and was **out of this landing**; the 15-minute grid shipped afterwards (see
> "What changed after the landing").
>
> **Status 2026-11-27.** The HBPE sidecar code (`backend/apps/hbpe/`) is the same
> in Companion Memory v2026.11.26, the latest release, as in `main`. This note
> records the decisions as they were taken. Where the code has since moved on, the
> sections below say so, and the last section lists the differences in one place.
> The short version: buckets are 15 minutes (96 per day), the transformer is
> 256-wide with 6 layers, the D3 gate is led by Brier score, a supervised
> logistic head is preferred whenever it fits, and no L2 topic head exists yet.
>
> Sibling: [agent-harness-and-cold-start.md](agent-harness-and-cold-start.md)
> (#59/#63). Mute/snooze/`drift_flag` UX still belong to #63, not here.
>
> Plan snapshot as landed: [hbpe-landing.plan.md](hbpe-landing.plan.md).

The March paper is the right **ontology and loop**. We have evolved past
treating it as the **product backlog**. Paper-only would finish a 120k-param
day reconstructor and leave tomorrow's histogram as the same Nadaraya–Watson
average that live scoring already calls weak.

## What is true

The diagram shows the loop with today's transformer size and slot grid. The
supervised head that came later is not drawn (see "What serves, in order").

```mermaid
flowchart LR
  subgraph paperLoop [Paper loop]
    Qwen["Qwen L0/L1 labeler"]
    TS["hbpe.token_stream"]
    HMT["HMT 256d / 6 layers"]
    Kernel["30-day recency x DoW x month"]
    HMM["daypart Markov smoother"]
    Hist["GET /histogram 96 x 15min"]
    Qwen --> TS --> HMT --> Kernel --> HMM --> Hist
  end
  subgraph live [Appliance surfaces]
    Score["prediction_log + prediction_score"]
    Week["GET /forecast 7d occurrence"]
    Metrics["ci_derived.daily_metrics"]
    UI["Forecast + forecast.calibration"]
  end
  Hist --> Score
  Hist --> UI
  Week --> UI
  Metrics -.->|"inference-time lifts only"| Kernel
```

- **Paper §3.4 is the forecast.** `InferenceEngine.predict` runs the encoder on
  each of the last 30 *history* days (`WINDOW_DAYS = 30`), then weights them with
  `recency(λ=7) × DoW boost (2) × month-of-year boost × metric coverage weight`
  (`pipeline/kernel.py`). That is a kernel smoother. The transformer is a
  per-day reconstructor feeding it.
- **Paper HMT was half-there at landing.** Token + bucket + level embeddings
  existed. Structured hierarchical attention and real `P(L0)·CE(L1|L0)` were
  stubs, and `l2_probs` stayed `{}`. Both stubs are filled in:
  `hierarchical_src_mask` is in `model/transformer.py` and `_joint_loss` in
  `model/trainer.py` weights the L1 loss by the model's own L0 probability. The
  evaluator is still leave-one-token-out reconstruction, not next-day skill.
- **A second prediction plane grew up around it.** Live Brier/ECE/top-1, week
  occurrence, Nest `metricForecast` / `placeForecast`, `hbpe.l0` anomalies,
  `forecast.calibration`. Those consume a better kernel. They are not reasons
  to train HBPE on derivation findings.

At landing, buckets stayed **30 min / 48** and the 15-minute redesign was left
as capacity work. That has since shipped: `buckets.py` sets `BUCKET_MINUTES = 15`
(96 slots per day) and migration `20260828120000_hbpe_life_forecast.sql` limits
`bucket_index` to 0..95. That migration also emptied `hbpe.token_stream` and
`hbpe.prediction_log`, because their 30-minute indices do not map onto the new
grid, so both tables refill at the new resolution.

## How much the paper weighs

| Keep from the paper | Evolved past |
|---|---|
| L0 fixed 8 / living L1 / L2 as *content topics* | Treating HMT output as the forecast (the paper itself aggregates) |
| Token stream + SOD/EOD + summary gap-fill at 0.7 | 10 calendar events/day; Qwen-on-everything |
| Small HMT, ONNX, nightly LoRA, T calibration, q10/q50/q90 | Evaluator targets with no baseline |
| Recency λ=7 and DoW×2 as the *core* kernel | Ignoring daily_metrics / week occurrence / Forecast honesty |
| Local-first, no external APIs | Feeding planned blocks or engine hypotheses into tokens |

HBPE L2 (content topics) ≠ life-graph L2 (derived relationships). Do not
conflate.

**daily_metrics:** never training tokens, never `metric_anomalies` as labels.
Use them as **inference-time kernel covariates** with the same 14-day coverage
floor as #63 (`COLD_START_MIN_DAYS = 14`, coverage ≥ 0.5 in
`pipeline/metric_lifts.py`).

## Channels (do not mix)

| Object | Engine | Surface |
|---|---|---|
| 24h occupancy (bucket × L0/L1) | Histogram kernel + HMM | `GET /histogram`, GraphQL `forecast`, `forecast.read` |
| 7d occurrence (cluster × day) | Renewal / `week_forecast` | `GET /forecast`, GraphQL `weekForecast` |
| Metric bands | Nest `MetricForecastService` | GraphQL `metricForecast` |
| Next place | Nest `PlaceForecastService` | GraphQL `placeForecast`, `places.next` |

Do not stretch the transformer to a week.

## Locked decisions

| # | Decision |
|---|---|
| **D1** | Two objects, two engines (table above). |
| **D2** | Inference-time structure (HMM + kernel covariates) ships regardless of the transformer gate. Hierarchical attention / real conditional loss require retrain+export. |
| **D3** | As landed: serve HMT if it beats **B1** by **+5 pp L0 top-1** *or* (strictly better Brier vs B1 **and** better ECE vs B2). Else serve **B2 emissions + HMM**. Persist one `prediction_score` row per `model_version`. **Today** the gate is Brier-led, see below. |
| **D4** | No 15-min buckets, static-labeler drain, seasonal pass, `fromDue`, or training on derivation tables in this PR. The 15-minute grid shipped later (see above). |
| **D5** | Branch `feat/hbpe-landing`. Not on the harness/cold-start PR. |

### D3 today

`pick_served_model` in `pipeline/serve.py` no longer uses the top-1 rule. Top-1 is
still computed and stored as a diagnostic. The gate now serves the transformer
only when both of these hold:

- its Brier score beats the better of B1 and B2 by at least `BRIER_MARGIN = 0.02`;
- its ECE is no more than `ECE_TOLERANCE = 0.02` worse than the better baseline.

Otherwise it serves whichever of B1 and B2 has the lower Brier score. If scores
are missing it serves HMT when a checkpoint exists, else B1. `TOP1_MARGIN = 0.05`
is still defined in the file but nothing reads it. The serve gate was changed on
2026-10-06 (#3007); the reason given in the code is that top-1 rewards a model
that collapses onto the most common class.

### What serves, in order

`InferenceEngine.predict` (`pipeline/inference_engine.py`) picks the emissions for
the 96 slots like this:

1. With no checkpoint or fewer than 16 history days (`MIN_TRAIN_DAYS`), it picks
   B1 when there is any history, else B2, and marks the histogram still-learning
   unless the head in step 3 takes over.
2. Otherwise the D3 gate above chooses between HMT, B1 and B2.
3. A supervised logistic head (`pipeline/supervised.py`, 40 features, refit per
   forecast date) replaces that choice whenever it can be fit. It needs at least
   200 training rows (`MIN_TRAIN_ROWS`) and two classes. The rows are counted after
   every empty slot of an observed day is filled with a background rhythm
   (`densify` in `pipeline/rhythm.py`), so a few days of history are enough. The
   code comment calls it "preferred over the older families whenever it fits".

HMT, B1 and B2 emissions are scaled by the metric class priors and then smoothed
by the daypart forward-backward pass in `pipeline/hmm.py`. The `model_version`
field on the histogram says which one was served.

## L2 topic head — not built

`hbpe.token_stream` can already hold `level='L2'` rows from content labeling.
The histogram always returns `l2_probs: {}`: the empty object is written in
`InferenceEngine.predict`, and no L2 head exists in the model. `L2_MIN_TOKENS`
(50, in `pipeline/l2_gate.py`) is a gate that nothing calls: `l2_head_enabled`
has no caller, and the nightly drift step only logs the count of L2 tokens.
Do **not** mint L2 from daily_metrics or the life graph. A future `'hbpe.l2'`
anomaly detector waits on that head.

## What #63 still owns

Mute / snooze / OpenClaw heartbeat `drift_flag` UX. The 14-day copy floor and
Brief cap already shipped in [agent-harness-and-cold-start.md](agent-harness-and-cold-start.md).
This landing reuses that floor for metric lifts (`metric_lift = 1` below it —
still-learning, not "usually").

## What changed after the landing

All rows hold in `main` and in v2026.11.26.

| Topic | At landing | Today | Where |
|---|---|---|---|
| Bucket grid | 30 min, 48 per day | 15 min, 96 per day; `bucket_index` 0..95 | `buckets.py`; migration `20260828120000` |
| Transformer size | 64 dims, 2 layers | `D_MODEL = 256`, `N_LAYERS = 6`, 8 heads | `model/transformer.py` |
| D3 gate | +5 pp top-1, or Brier and ECE | Brier margin 0.02 and ECE tolerance 0.02 | `pipeline/serve.py` |
| Supervised head | none | logistic head, preferred when it fits | `pipeline/supervised.py`; `inference_engine.py` |
| Month-of-year boost | planned | in the kernel weight | `pipeline/kernel.py` |
| L2 topic head | skipped until data exists | still not built; `l2_probs` is always `{}` | `inference_engine.py`; `pipeline/l2_gate.py` |
| Nightly `cache_invalidation` step | planned | a stub that returns `skipped`; the engine reloads when the model files change | `pipeline/nightly_runner.py`; `inference_engine.py` |

<!-- sources: memory-rel:backend/apps/hbpe/src/ci/hbpe/buckets.py:1-8; memory-rel:backend/apps/api/db/postgres/migrations/20260828120000_hbpe_life_forecast.sql:66-79; memory-rel:backend/apps/hbpe/src/ci/hbpe/model/transformer.py:28-48; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/serve.py:1-107; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/inference_engine.py:101-102,544-824; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/supervised.py:47-51,196-222; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/rhythm.py:209-245; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/kernel.py:15-58; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/l2_gate.py:9-46; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/nightly_runner.py:661-689; memory-rel:backend/apps/hbpe/src/ci/hbpe/pipeline/metric_lifts.py:16-17; memory: identical (diff -rq of backend/apps/hbpe is empty) -->

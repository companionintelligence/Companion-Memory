# Personal AI Architecture: Persona DB Training & Inference Planning with Decision Models (JEV/Laya/Clef)

**Status:** PROPOSAL & IMPLEMENTATION SPECIFICATION. Only the scaffolding in the table below is built.  
**Author:** Companion Engineering  
**Date:** November 11, 2026  
**Target Systems:** `Companion-Memory` (HBPE/Inference), `Companion-Hub` (Training Pool), `CI-Server` (Persona DB/Graph)

> **Status 2026-11-27.** This is a plan. No decision model has been trained, no
> trained weights ship, and no persona dataset is produced by any running job. The
> metrics, latencies and percentages below are targets, not measurements. The table
> says what exists in Companion Memory `main` and in v2026.11.26, the latest release
> (the HBPE sidecar code is identical in both). Hub facts are those of Companion Hub
> v0.3.16.
>
> | Piece | State | Where |
> |---|---|---|
> | NestJS `domains/model-routing` (`ContrastiveDecisionService`, `ModelTierRouter`, `ActionVectorArena`) | Built. `scoreIngressCommitment` is the pre-filter in `InboxScanService` (`*/30 * * * *`) and `TodoScanService` (`0 6 * * *`), and `POST /model-routing/ingress` calls the same function. It asks the HBPE sidecar (`/decision/ingress`) when that is available. | `backend/apps/api/src/domains/model-routing/services/ContrastiveDecisionService.ts`; `domains/planning/services/InboxScanService.ts`, `TodoScanService.ts` |
> | `LocalDecisionEngine` | Built. Scores a few keyword lists with a sigmoid, loads no model, and reports every answer as `calibrated=True`. | `inference/decision_model.py` |
> | `DecisionModelClient` | Built. Calls an HTTP endpoint when one is set, else falls back to `LocalDecisionEngine`. | `inference/decision_model.py` |
> | Sidecar routes `/decision/ingress`, `/decision/rerank`, `/decision/l0` | Built. They carry no feature flag of their own. | `api.py` |
> | Further API callers of those routes | Built, behind three switches, all off by default: `MEMORY_INGRESS_DECISION`, `SEARCH_TRAINED_RERANK`, `PLANNING_COMMITMENT_DECISION`. The pre-filter in the first row is not behind them. | `common/hbpe/decisionFlags.ts` |
> | L0 fast path in the labeler | Built, off by default (`HBPE_ENABLE_DECISION_MODELS`). With neither `HBPE_DECISION_MODEL_ENDPOINT` nor `DECISION_MODEL_URL` set, the answer is the keyword engine's. The labeler uses that answer only when its probability is at least `HBPE_DECISION_CONFIDENCE_THRESHOLD` (0.75); otherwise, or when the call fails, it asks Qwen. The setting is meant for a deployment with a trained model behind the endpoint. | `config.py`; `tokenizer/qwen_labeler.py` |
> | Promotion gate library | Built. Defaults: Brier at most 0.20, ECE at most 0.10, accuracy at least baseline plus 0.02, at least 200 evaluation items. These are the thresholds in code; the tables below use stricter numbers as targets. With a remote decision endpoint, `HBPE_DECISION_GATE_ENFORCE` (off by default) limits the endpoint to the intent question and only while the gate file says it passed. | `model/decision_gate.py`; `inference/decision_model.py` |
> | `UnslothDecisionTrainer` | Scaffold. It runs no Unsloth training. It scores the held-out intent items with the keyword baseline, writes `decision_model_meta.json` and `decision_gate.json`, and the gate fails with "no trained model" unless a trained predictor is supplied. | `model/unsloth_decision_trainer.py` |
> | Persona extractor (`PersonaDataExtractor`, `train_persona_decision_model`) | Built as a library. Its module is `model/persona_extractor.py`; there is no `dataset/` directory and no `extract_dataset` script. No production code calls it; its tests do. Free text is redacted before it goes into an item, within the limits the module's docstrings list. `HBPE_PERSONA_EXPORT_DIR` is read by those tests, which skip when it is unset. | `model/persona_extractor.py`; `tests/test_persona_extractor.py` |
> | Hub training routes (`POST /api/training/jobs` and the pool routes) | Built. The job-type list includes `unsloth_decision_train`, the target-format list includes `unsloth_decision_lora`, and the dataset formats are `token_stream_jsonl`, `arrow` and `parquet`. The runner always starts the HBPE token-stream trainer, whatever the manifest's `jobType` says. The shipped runner image has no Python runtime, so a job cannot run there. | Hub `modules/training/training.types.ts`, `training.dto.ts`, `training-runner.service.ts`, `Dockerfile` |
> | Placement and eval-gate helpers | Written, with tests, not wired into the running Hub. Its manifest schema has an optional `evalGate`. | Hub `modules/training-jobs/`, not imported by the backend |
> | Trained decision weights (Laya 320M, Clef 421M, Qwen head) | Not built. | no loader; the names appear only as default model names (`decision-laya` in the client, `Convai/Laya-320M` in the persona trainer) |
> | HBPE nightly LoRA adapter (rank 8, alpha 16) | Built and in the nightly pipeline. It is a different job from the decision models in this plan. | `backend/apps/hbpe/src/ci/hbpe/model/lora.py`; `model/nightly_finetune.py` |
> | Section 6 milestones | 1 and 2 are scaffolding and a library; 3 and 4 are not started. | n/a |
>
> The HBPE transformer is 256 wide with 6 layers (`model/transformer.py`), not the
> 64 and 2 that test TR-DEC-06 names.

---

## 1. Executive Summary: The Personal AI Paradigm Shift

A true **Personal AI** cannot merely be a generic off-the-shelf autoregressive LLM (e.g. Qwen, Llama, or Claude) accessed over an API. Autoregressive token-by-token generation suffers from fundamental limitations when deployed as an embedded personal assistant:
1. **Uncalibrated Latency:** Generating 30–100 tokens takes 400ms–2500ms even on local GPUs. Running this on every incoming message, calendar event, browser visit, or notification quickly stalls appliances and drains mobile batteries.
2. **Hallucinatory Commitments & Gating:** Generating free-form text or JSON to answer simple questions like *"Did the user make a firm commitment?"* or *"What activity type is this?"* frequently yields syntax errors, drifting probabilities, and uncalibrated confidence.
3. **Privacy & Locality Risk:** Routing raw personal lifelogs through external cloud APIs leaks sensitive personal context.

### The Solution: Dual-Engine "System 1 + System 2" Personal Architecture
This architecture introduces a non-autoregressive **System 1 Decision Engine** (based on JEV open alternatives: Convai Laya 320M, Clef 421M, and Unsloth `FastDecisionModel`) working in tandem with a **System 2 Autoregressive Reasoner** (Qwen3-8B). The latency figures below are design targets.

```
                                  [ Personal Event Stream ]
                 (Communications, Calendar, Notes, Health, Browser Activity)
                                              │
                                              ▼
                        ┌──────────────────────────────────────────────┐
                        │       System 1: Fast Decision Engine         │  <10ms target
                        │ (Convai Laya 320M / Clef / FastDecisionModel)│  Calibrated (target)
                        ├──────────────────────────────────────────────┤
                        │ 1. Memory Ingress: should_remember (noul)     │ ──> Drop noise (P < 0.25)
                        │ 2. Live Planning: is_commitment / urgency    │ ──> Direct tool dispatch
                        │ 3. Retrieval Reranking: is_relevant / decay  │ ──> Filter vector candidates
                        │ 4. Proactive Insights: utility vs disruption │ ──> Suppress untimely pings
                        └──────────────────────┬───────────────────────┘
                                               │ Ambiguous / Complex
                                               │ (Confidence < Threshold)
                                               ▼
                        ┌──────────────────────────────────────────────┐
                        │         System 2: Autoregressive LLM         │  Deep Multi-Turn Reasoning
                        │                 (Qwen3-8B)                   │  300ms–2000ms
                        └──────────────────────────────────────────────┘
```

The substrate powering this is the **Persona DB**: a user's own personal data lake on their appliance, spanning their messages, calendar events, browser activity, health and location tracks, notes and the entity knowledge graph. The plan trains on a user's own export, on that user's own hardware. No export is committed to the repository or used by the default test suite.

---

## 2. The Four Personal AI Subsystems Powered by Decision Models

### Subsystem A: Reflexive Memory Ingress & Gating (System 1 Filter)
- **Objective:** Prevent memory bloat and vector pollution by filtering inbound chatter in $<10\text{ms}$.
- **Decision Questions:**
  - `should_store` (`noul`): Does this message or note contain durable personal knowledge, tasks, or preferences? (Drop if $P < 0.25$).
  - `memory_partition` (`choice`: `episodic_event`, `semantic_fact`, `procedural_preference`, `ephemeral_chat`).
  - `privacy_level` (`score`: 0=Public, 1=Personal, 2=Confidential/Sensitive). Would trigger on-device encryption or masking.
- **Target impact:** Remove most ephemeral chatter from Postgres write paths and vector embedding queues. No figure has been measured.
- **Built so far:** the sidecar's `/decision/ingress` answers `intent`, `is_commitment` and `sensitivity` from keywords. `should_store` and `memory_partition` do not appear in code, and `privacy_level` appears only in the persona extractor's item fields.

### Subsystem B: Live Planning & Action Commitment Gating
- **Objective:** Recognize when the user or companion makes a commitment, triggering automated tools without waiting for an LLM reasoning chain.
- **Decision Questions:**
  - `is_commitment` (`noul`): Did the user explicitly commit to an action, deadline, or appointment?
  - `action_type` (`choice`: `none`, `calendar_booking`, `todo_create`, `search_query`, `agent_delegate`).
  - `urgency` (`score`: 0=Someday, 1=Normal, 2=Time-sensitive, 3=Immediate).
  - `needs_confirmation` (`noul`): Does this action require explicit user confirmation before execution?
- **Target impact:** Fast-path action triggers in single-digit milliseconds. High-confidence actions ($P \ge 0.90$) would stage calendar events or tasks with no perceived latency.
- **Built so far:** `scoreIngressCommitment` filters the inbox scan and the to-do scan before the LLM pass, and `planning.acceptProposedTask` and `planning.declineProposedTask` are registered tools. The commitment signal that reaches that filter comes from the sidecar's keyword scorer unless a decision endpoint is configured.

### Subsystem C: Calibrated Knowledge Graph Reranking & Dynamic Fact Deprecation
- **Objective:** Stop semantic vector search from surfacing outdated or irrelevant memories.
- **Decision Questions:**
  - `is_relevant` (`noul`): Is this candidate snippet genuinely useful for the current goal?
  - `contradiction_status` (`choice`: `reinforces`, `supersedes`, `orthogonal`, `contradicts`).
  - `temporal_decay` (`score`: 0=Current/Active, 1=Recent, 2=Historical/Stale).
- **Dynamic Fact Deprecation (proposed):** When a newly ingested memory is evaluated against existing graph nodes and scores `supersedes` with $P \ge 0.85$, the memory graph would mark the predecessor fact as deprecated. The sidecar's `/decision/rerank` has `is_relevant` and `temporal_freshness` heads; there is no `contradiction_status` question in code.

### Subsystem D: Proactive Insight & Serendipity Gating ("Unannoying Agency")
- **Objective:** Enable the Personal AI to surface unprompted insights (sleep patterns, recurring task fatigue, neglected relationships) without becoming intrusive spam.
- **Decision Questions:**
  - `insight_utility` (`score`: 0=Trivial, 1=Helpful, 2=Actionable Breakthrough).
  - `user_interruptibility` (`noul`): Given time-of-day, active calendar state, and recent keyboard/app cadence, is now an appropriate moment?
  - `delivery_channel` (`choice`: `silent_widget`, `daily_digest`, `urgent_notification`).
- **Mathematical Gate:**
  $$\text{Actionable Score} = \text{Utility} \times P(\text{receptive}) - \text{Disruption Cost}$$
  Only deliver push notifications when $\text{Actionable Score} > \tau_{\text{notify}}$. Proposed only; no code implements it.

---

## 3. The Persona DB Dataset

The training data is the user's own export, kept on the user's appliance. The sources below are mapped onto self-supervised and semi-supervised tasks. Nothing here depends on one particular person's archive, and the plan states no dataset sizes.

| Data Source | Primary Fields Extracted | Target Decision Model Task |
| :--- | :--- | :--- |
| **Email and chat messages** | Message text, timestamps, sender/recipient, thread trees | `is_commitment`, `action_type`, `urgency`, communication tone calibration |
| **Calendar events and takeout exports** | Event title, description, start/end, attendees, location | HBPE Stage 1 `l0_class` activity classifier (`WORK`, `EXERCISE`, etc.) |
| **Browser activity** | URL, page title, dwell time, transitions | Topic clustering, deep work vs. distraction detection, `should_remember` |
| **Entity knowledge graph** | Persons, concepts, organizations, relationships | `is_relevant` retrieval reranking, entity deduplication & resolution |
| **Health and location tracks** | Timestamp, activity type, HR, duration, coordinates | Circadian rhythm prediction, physical fatigue / rest state classification |
| **Assistant-chat and note exports** | Multi-turn prompts, generated code, thoughts, snippets | Personal AI stylistic alignment, `memory_partition` classification |

The sources `PersonaDataExtractor` parses today are far narrower than this table. It reads group-chat message files, and Google Tasks and saved places from a Takeout zip, at fixed test-staging paths in an export folder (`persona_extractor.py:442-660`). Browser, health and entity-graph sources have no parser in that module.

---

## 4. End-to-End Training Pipeline on Companion Hub Pool (proposed)

Training jobs would be packaged as declarative JSON manifests and submitted to the Hub pool via `POST /api/training/jobs`. The Hub route exists, but nothing in Hub or Memory submits a job today. The diagram is the intended flow, not a running one.

```mermaid
flowchart LR
    A["Persona DB Export<br>(the user's own data)"] --> B["Persona curation<br>(persona_extractor.py)"]
    B --> C["JSONL Decision Sets<br>(train.jsonl, eval.jsonl)"]
    C --> D["Hub training placement"]
    D --> E["Worker appliance node"]
    E --> F["Unsloth FastDecisionModel<br>4-bit QLoRA Training"]
    F --> G["Promotion gate<br>(decision_gate.py)"]
    G --> H["Hot-swap personal LoRA<br>(HBPE / Decision Engine)"]
```

### Appliance Hardware Allocation (proposed)
The plan needs three worker classes, to be chosen at submit time. These are intentions, not a deployed layout; the Hub does not choose a worker class today.
- **AMD GPU worker:** fast decision-model fine-tuning (ModernBERT-320M class, rank-16 LoRA) and the HBPE batch trainer.
- **NVIDIA GPU worker:** the Qwen3.5-0.8B decision model, embedding training and the larger persona-style adapter.
- **Any worker with enough free VRAM:** everything else.

When Hub offloads a job, it picks the peer with the most free VRAM among those that accept training and have no training job running. The job does not name a node.

The oMLX CUDA helper in Hub is an opt-in prefill accelerator for a Mac's oMLX serving. It is not an NVIDIA inference bridge for this plan.

---

## 5. Table of Planned Training Tests

All numbers in the gate column are targets. The gate that code would enforce today is the one in `model/decision_gate.py` (see the status table); the stricter targets here would need that file's thresholds changed first.

| Test ID | Model / Task | Dataset Slice | Architecture & Base | Target Evaluation Gates | System 2 Fallback |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **TR-DEC-01** | **Activity L0 Classifier**<br>(Stage 1 behavioral tagging) | Calendar events | Convai Laya (ModernBERT 320M) + Unsloth LoRA ($r=16$) | Top-1 Acc $\ge 92\%$<br>Brier $\le 0.10$<br>ECE $\le 0.05$ | `get_qwen().generate()` on Qwen3-8B |
| **TR-DEC-02** | **Action Commitment Gate**<br>(`is_commitment`, `urgency`) | Message threads | Clef Intent (ModernBERT 421M) | Precision $\ge 90\%$<br>Recall $\ge 88\%$<br>ECE $\le 0.04$ | Autoregressive JSON tool-planner |
| **TR-DEC-03** | **Memory Ingress Filter**<br>(`should_store`, `privacy_level`) | Multi-source inbox (assistant chats, notes, web history) | Qwen3.5-0.8B (Unsloth 4-bit QLoRA) | Noise drop $\ge 70\%$<br>False Neg $\le 1.5\%$<br>Latency $< 12\text{ms}$ | Ingest everything into staging buffer |
| **TR-DEC-04** | **Retrieval Reranker & Conflict Detector**<br>(`is_relevant`, `supersedes`) | Entity graph + historical search logs | ModernBERT-320M Dual-Encoder Head | MRR@10 $\ge 0.85$<br>Conflict Det $\ge 89\%$<br>Brier $\le 0.12$ | Raw cosine distance on vector embeddings |
| **TR-DEC-05** | **Proactive Insight Gater**<br>(`utility`, `interruptibility`) | Chronological timeline + activity rhythm token streams (HBPE) | Convai Laya 320M Decision Head | Utility AUC $\ge 0.91$<br>Disruption rate $< 5\%$ | Suppress notification to silent daily digest |
| **TR-DEC-06** | **HBPE Nightly LoRA Adapter**<br>(Behavioral forecast transition matrix). This job already runs nightly in the HBPE pipeline; the test would measure it. | Personal token stream (`hbpe.token_stream`) | HBPE Transformer ($d=256$, $L=6$) + Rank-8 LoRA | MAE $\le 0.08$<br>Walkforward Lift $> 5\%$ | Base model checkpoint without adapter |
| **TR-DEC-07** | **Entity Resolution & Alias Matcher**<br>(`is_same_person`) | Communication participants and address stubs | ModernBERT 320M Binary Matcher | F1 $\ge 0.96$<br>False Merge rate $< 0.1\%$ | Exact normalized email/phone string matching |
| **TR-DEC-08** | **Tone & Persona Stylistic Adapter**<br>(Personal AI voice generation) | Sent messages | Qwen3-8B (Unsloth QLoRA, $r=32$) | Perplexity $\le 4.2$<br>Persona adherence $\ge 88\%$ | Base generic Qwen3-8B prompt |

The tone examples for TR-DEC-08 would come from `build_tone_examples`. It is off unless `HBPE_TONE_EXAMPLES_ENABLED` is set, and it runs every field through the redactor (`persona_extractor.py:721-809`).

---

## 6. Implementation Roadmap & Verification Milestones

1. **Milestone 1: Fast Decision Engine & HBPE Fast-Path (scaffolding built, no trained model)**
   - `DecisionModelClient` and `LocalDecisionEngine` exist in Companion Memory, and the labeler can take the L0 fast path when `HBPE_ENABLE_DECISION_MODELS` is on. The engine behind it is a keyword scorer, not a trained decision model.
   - Built: `ContrastiveDecisionService` (embeds through `EmbeddingGenerationService`, so with the appliance's embedding model, `nomic-embed-text` by default; it has a character-trigram fallback) and the `scoreIngressCommitment` pre-filter in `InboxScanService` and `TodoScanService`.
   - No latency has been measured against a trained model.
2. **Milestone 2: Persona Dataset Curation Pipeline (library written, not run by any job)**
   - `PersonaDataExtractor` in `backend/apps/hbpe/src/ci/hbpe/model/persona_extractor.py` turns export folders into decision items, labelled by keyword rules, and holds them in memory; it writes no dataset file. No scheduled job or command runs it.
3. **Milestone 3: Local Hub Training Runs (TR-DEC-01 & TR-DEC-02), not started**
   - Needs a trainer that does real Unsloth training, a job manifest for it, and the promotion gate fed with real metrics.
4. **Milestone 4: Live Action Commitment & Insight Integration, not started**
   - Wire `is_commitment` gating into the Companion Memory runner and planner.
   - Activate calibrated proactive insight push notifications.

<!-- sources: memory-rel:backend/apps/hbpe/src/ci/hbpe/inference/decision_model.py:36-175,312-381,560-575; memory-rel:backend/apps/hbpe/src/ci/hbpe/api.py:382-436; memory-rel:backend/apps/api/src/common/hbpe/decisionFlags.ts:9-30; memory-rel:backend/apps/api/src/domains/model-routing/services/ContrastiveDecisionService.ts:696-760; memory-rel:backend/apps/api/src/domains/planning/services/InboxScanService.ts:534-570; memory-rel:backend/apps/hbpe/src/ci/hbpe/config.py:200-240; memory-rel:backend/apps/hbpe/src/ci/hbpe/tokenizer/qwen_labeler.py:386-415; memory-rel:backend/apps/hbpe/src/ci/hbpe/model/decision_gate.py:43-53; memory-rel:backend/apps/hbpe/src/ci/hbpe/model/unsloth_decision_trainer.py:328-346; memory-rel:backend/apps/hbpe/src/ci/hbpe/model/persona_extractor.py:433-720,728-809; memory-rel:backend/apps/hbpe/tests/test_persona_extractor.py:36-49; memory-rel:backend/apps/hbpe/src/ci/hbpe/model/transformer.py:28-33; hub-rel:packages/backend/src/modules/training/training.controller.ts:39-129; hub-rel:packages/backend/src/modules/training/training.types.ts:5-18; hub-rel:packages/backend/src/modules/training/training-runner.service.ts:206-212; hub-rel:packages/backend/src/modules/training/training-pool.service.ts:72-81; hub-rel:Dockerfile:33-45,175; hub-rel:packages/backend/src/modules/training-jobs/ (nothing outside it imports it); hub-rel:docs/CLI.md:1621-1628; the Memory files are the same in memory -->

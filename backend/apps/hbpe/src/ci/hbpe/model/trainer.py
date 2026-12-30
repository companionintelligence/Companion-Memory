"""
HMT Trainer — MAE pre-training (T2.2) and hierarchical fine-tuning (T2.3).

train_l0_mae:
  Masked autoencoder on L0-only sequences.  75% masking, AdamW lr=1e-4,
  cosine decay, early stopping.  Saves l0_mae_checkpoint.pt.

train_hmt_joint:
  Fine-tunes HMTModel (L0+L1) from the L0 checkpoint.  Joint loss:
    L_total = CE(L0) + Σ_i P̂(L0=c_i) · CE(L1_i | L0=c_i)
  L2 is skipped until a user clears L2_MIN_TOKENS (see pipeline/l2_gate.py).
  Saves hmt_checkpoint.pt.

Implements T2.2 (CI-Server-apo) and T2.3 (CI-Server-8ms).
"""

from __future__ import annotations

import logging
import math
import random
from pathlib import Path

import torch
import torch.nn as nn
from torch.optim import AdamW
from torch.optim.lr_scheduler import CosineAnnealingLR

from ci.hbpe.model.checkpoints import (
    HMT_CKPT,
    L0_MAE_CKPT,
    architecture_fingerprint,
    l1_vocab_fingerprint,
    save_candidate_vocab,
    user_ckpt_dir,
    write_architecture_stamp,
)
from ci.hbpe.model.dataset import (
    InsufficientTrainingData,
    TokenStreamDataset,
    split_metadata,
)
from ci.hbpe.model.train_io import (
    atomic_torch_save,
    resolve_device,
    seed_everything,
    select_monitor_loss,
)
from ci.hbpe.model.transformer import HMTModel, L0MAEModel
from ci.hbpe.model.vocab import (
    EOD_IDX,
    MASK_IDX,
    PAD_IDX,
    SOD_IDX,
    Vocab,
    build_l0_vocab,
    build_l1_vocab,
)

log = logging.getLogger(__name__)

MASK_RATE = 0.75
LR = 1e-4
N_EPOCHS = 50
PATIENCE = 7  # early-stopping patience (epochs without val improvement)
WEIGHT_DECAY = 0.01

# Tokens that are never masked (structural tokens)
_NO_MASK = {SOD_IDX, EOD_IDX, PAD_IDX, MASK_IDX}


def _snapshot(model: nn.Module) -> dict[str, torch.Tensor]:
    """Freeze the best epoch off-device until the entire run succeeds."""
    return {
        name: param.detach().to("cpu", copy=True)
        for name, param in model.state_dict().items()
    }


def _epoch_loss(total: float, batches: int, stage: str, training: bool) -> float:
    split = "training" if training else "validation"
    if not batches:
        raise InsufficientTrainingData(f"No usable {stage} {split} batches")
    if not math.isfinite(total):
        raise FloatingPointError(f"Non-finite {stage} {split} loss")
    return total / batches


def _note_train_progress(user_id: str, phase: str, epoch: int, n_epochs: int) -> None:
    """Surface epoch progress on the Forecast strip (train can take ~an hour)."""
    try:
        from ci.hbpe.functions import update_pipeline_progress

        update_pipeline_progress(
            user_id,
            done=epoch,
            total=n_epochs,
            detail=f"{phase} epoch {epoch} of {n_epochs}",
        )
    except Exception:
        pass


def train_l0_mae(
    user_id: str,
    train_ds: TokenStreamDataset,
    val_ds: TokenStreamDataset,
    device: str | None = None,
    *,
    test_dates: list[str] | None = None,
) -> Path:
    """
    Pre-train the L0 MAE model and save the best checkpoint.

    Returns the path to the saved checkpoint.
    """
    metadata = split_metadata(train_ds, val_ds, test_dates)
    device = resolve_device(device)
    seed_everything()
    log.info(
        "Training L0 MAE on device=%s  train=%d val=%d days",
        device,
        len(train_ds),
        len(val_ds),
    )

    vocab = build_l0_vocab()
    model = L0MAEModel(vocab_size=len(vocab)).to(device)
    optimiser = AdamW(model.parameters(), lr=LR, weight_decay=WEIGHT_DECAY)
    scheduler = CosineAnnealingLR(optimiser, T_max=N_EPOCHS, eta_min=LR / 10)

    ckpt_dir = user_ckpt_dir(user_id, create=True)
    ckpt_path = ckpt_dir / L0_MAE_CKPT

    best_val_loss = math.inf
    best_checkpoint = None
    patience_counter = 0

    for epoch in range(1, N_EPOCHS + 1):
        _note_train_progress(user_id, "pretrain", epoch, N_EPOCHS)
        train_loss = _run_epoch(
            model, train_ds, vocab, device, optimiser, training=True
        )
        val_loss = (
            _run_epoch(model, val_ds, vocab, device, optimiser=None, training=False)
            if len(val_ds)
            else train_loss
        )
        scheduler.step()

        monitor, monitor_name = select_monitor_loss(train_loss, val_loss, len(val_ds))
        if epoch == 1 and monitor_name == "train":
            log.warning(
                "No validation days for %s: early stopping watches train loss", user_id
            )
        improved = monitor < best_val_loss - 1e-4
        if improved:
            best_val_loss = monitor
            patience_counter = 0
            best_checkpoint = {
                **metadata,
                "epoch": epoch,
                "model_state": _snapshot(model),
                "vocab_size": len(vocab),
                "val_loss": best_val_loss,
                "monitor": monitor_name,
                "architecture": architecture_fingerprint(),
            }
            log.info(
                "Epoch %d/%d  train=%.4f  val=%.4f  best so far",
                epoch,
                N_EPOCHS,
                train_loss,
                val_loss,
            )
        else:
            patience_counter += 1
            log.info(
                "Epoch %d/%d  train=%.4f  val=%.4f  (patience %d/%d)",
                epoch,
                N_EPOCHS,
                train_loss,
                val_loss,
                patience_counter,
                PATIENCE,
            )
            if patience_counter >= PATIENCE:
                log.info("Early stopping at epoch %d", epoch)
                break

    if not math.isfinite(best_val_loss) or best_checkpoint is None:
        raise RuntimeError(
            f"L0 MAE training produced no checkpoint for {user_id} "
            "(every epoch loss was non-finite or no epoch improved)"
        )
    atomic_torch_save(best_checkpoint, ckpt_path)
    log.info(
        "L0 MAE pre-training complete. Best val loss=%.4f  checkpoint=%s",
        best_val_loss,
        ckpt_path,
    )
    return ckpt_path


# ── Epoch loop ────────────────────────────────────────────────────────────────


def _run_epoch(
    model: L0MAEModel,
    dataset: TokenStreamDataset,
    vocab: Vocab,
    device: str,
    optimiser: AdamW | None,
    training: bool,
) -> float:
    model.train(training)
    total_loss = 0.0
    n_batches = 0

    ctx = torch.enable_grad() if training else torch.no_grad()
    with ctx:
        for day_tokens in dataset:
            batch = _prepare_batch(day_tokens, vocab, device)
            if batch is None:
                continue  # day has no maskable L0 tokens

            token_ids, bucket_idxs, padding_mask, targets, mask_positions = batch
            logits = model(token_ids, bucket_idxs, padding_mask)  # (1, T, V)

            # Loss only on masked positions
            loss = _masked_ce_loss(logits, targets, mask_positions)

            if training and optimiser is not None:
                optimiser.zero_grad()
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimiser.step()

            total_loss += loss.item()
            n_batches += 1

    return _epoch_loss(total_loss, n_batches, "MAE", training)


def _prepare_batch(
    day_tokens: list[dict],
    vocab: Vocab,
    device: str,
) -> tuple | None:
    """
    Convert one day's token list to tensors ready for L0MAEModel.

    Returns None if there are no maskable L0 tokens in the day.
    Operates as a batch of 1 (B=1).
    """
    # Extract L0 tokens + SOD/EOD (skip L1/L2)
    l0_rows = [t for t in day_tokens if t["level"] in ("SOD", "EOD", "L0")]
    if not l0_rows:
        return None

    ids = [vocab.encode(t["token_id"]) for t in l0_rows]
    buckets = [t["bucket_idx"] for t in l0_rows]

    # Identify maskable positions (not SOD/EOD/PAD)
    maskable = [i for i, idx in enumerate(ids) if idx not in _NO_MASK]
    if not maskable:
        return None

    # Apply masking
    n_mask = max(1, round(len(maskable) * MASK_RATE))
    mask_positions = set(random.sample(maskable, n_mask))

    targets = list(ids)
    masked_ids = list(ids)
    for pos in mask_positions:
        masked_ids[pos] = MASK_IDX

    t_ids = torch.tensor([masked_ids], dtype=torch.long, device=device)
    t_buckets = torch.tensor([buckets], dtype=torch.long, device=device)
    t_pad = torch.zeros((1, len(ids)), dtype=torch.bool, device=device)
    t_targets = torch.tensor([targets], dtype=torch.long, device=device)

    return t_ids, t_buckets, t_pad, t_targets, mask_positions


def _masked_ce_loss(
    logits: torch.Tensor,  # (1, T, V)
    targets: torch.Tensor,  # (1, T)
    mask_positions: set[int],
) -> torch.Tensor:
    """Cross-entropy loss averaged over masked positions only."""
    pos_list = sorted(mask_positions)
    logits_m = logits[0, pos_list, :]  # (n_mask, V)
    targets_m = targets[0, pos_list]  # (n_mask,)
    return nn.functional.cross_entropy(logits_m, targets_m)


# ── T2.3 — Hierarchical joint fine-tuning ────────────────────────────────────

LR_FINETUNE = 5e-5  # lower LR for fine-tuning from pre-trained checkpoint


def train_hmt_joint(
    user_id: str,
    train_ds: TokenStreamDataset,
    val_ds: TokenStreamDataset,
    device: str | None = None,
    *,
    test_dates: list[str] | None = None,
) -> Path:
    """
    Fine-tune HMTModel (L0+L1) from the L0 MAE checkpoint.

    Joint loss: L_total = CE(L0) + mean_i[ P̂(L0=c_i) · CE(L1_i|L0=c_i) ]
    L2 deferred until l2_gate.L2_MIN_TOKENS.

    Returns path to saved hmt_checkpoint.pt.
    """
    metadata = split_metadata(train_ds, val_ds, test_dates)
    device = resolve_device(device)
    seed_everything()

    l0_vocab = build_l0_vocab()
    l1_vocab = build_l1_vocab(user_id)
    log.info(
        "Joint fine-tune: L0 vocab=%d  L1 vocab=%d  device=%s",
        len(l0_vocab),
        len(l1_vocab),
        device,
    )

    model = HMTModel(l0_vocab_size=len(l0_vocab), l1_vocab_size=len(l1_vocab)).to(
        device
    )

    # Load L0 backbone weights from MAE checkpoint
    ckpt_dir = user_ckpt_dir(user_id, create=True)
    mae_ckpt = ckpt_dir / L0_MAE_CKPT
    if mae_ckpt.exists():
        mae = torch.load(mae_ckpt, map_location=device, weights_only=True)
        if metadata and mae.get("split_manifest") != metadata["split_manifest"]:
            raise ValueError("Pretraining split does not match joint training")
        mae_state = mae["model_state"]
        # Copy weights that match (token_emb, pos_emb, encoder)
        model_state = model.state_dict()
        transferred = {
            k: v
            for k, v in mae_state.items()
            if k in model_state and model_state[k].shape == v.shape
        }
        model_state.update(transferred)
        model.load_state_dict(model_state)
        log.info(
            "Transferred %d/%d weight tensors from L0 MAE checkpoint",
            len(transferred),
            len(mae_state),
        )

    optimiser = AdamW(model.parameters(), lr=LR_FINETUNE, weight_decay=WEIGHT_DECAY)
    scheduler = CosineAnnealingLR(optimiser, T_max=N_EPOCHS, eta_min=LR_FINETUNE / 10)

    ckpt_path = ckpt_dir / HMT_CKPT
    l1_fp = l1_vocab_fingerprint(l1_vocab)
    best_val = math.inf
    best_checkpoint = None
    patience_ctr = 0

    for epoch in range(1, N_EPOCHS + 1):
        _note_train_progress(user_id, "train", epoch, N_EPOCHS)
        tr_loss = _run_joint_epoch(
            model, train_ds, l0_vocab, l1_vocab, device, optimiser, training=True
        )
        vl_loss = (
            _run_joint_epoch(
                model,
                val_ds,
                l0_vocab,
                l1_vocab,
                device,
                optimiser=None,
                training=False,
            )
            if len(val_ds)
            else tr_loss
        )
        scheduler.step()

        monitor, monitor_name = select_monitor_loss(tr_loss, vl_loss, len(val_ds))
        if epoch == 1 and monitor_name == "train":
            log.warning(
                "No validation days for %s: early stopping watches train loss", user_id
            )
        if monitor < best_val - 1e-4:
            best_val = monitor
            patience_ctr = 0
            best_checkpoint = {
                **metadata,
                "epoch": epoch,
                "model_state": _snapshot(model),
                "l0_vocab_size": len(l0_vocab),
                "l1_vocab_size": len(l1_vocab),
                "l1_vocab_fingerprint": l1_fp,
                "architecture": architecture_fingerprint(),
                "val_loss": best_val,
                "monitor": monitor_name,
            }
            log.info(
                "Epoch %d/%d  train=%.4f  val=%.4f  best so far",
                epoch,
                N_EPOCHS,
                tr_loss,
                vl_loss,
            )
        else:
            patience_ctr += 1
            log.info(
                "Epoch %d/%d  train=%.4f  val=%.4f  (patience %d/%d)",
                epoch,
                N_EPOCHS,
                tr_loss,
                vl_loss,
                patience_ctr,
                PATIENCE,
            )
            if patience_ctr >= PATIENCE:
                log.info("Early stopping at epoch %d", epoch)
                break

    if not math.isfinite(best_val) or best_checkpoint is None:
        raise RuntimeError(
            f"HMT joint training produced no checkpoint for {user_id} "
            "(every epoch loss was non-finite or no epoch improved)"
        )
    atomic_torch_save(best_checkpoint, ckpt_path)
    save_candidate_vocab(ckpt_dir, l1_vocab)
    write_architecture_stamp(user_id)
    log.info(
        "HMT joint fine-tuning complete. Best val=%.4f  ckpt=%s", best_val, ckpt_path
    )
    return ckpt_path


def _run_joint_epoch(
    model: HMTModel,
    dataset: TokenStreamDataset,
    l0_vocab: Vocab,
    l1_vocab: Vocab,
    device: str,
    optimiser: AdamW | None,
    training: bool,
) -> float:
    model.train(training)
    total_loss = 0.0
    n_batches = 0

    ctx = torch.enable_grad() if training else torch.no_grad()
    with ctx:
        for day_tokens in dataset:
            batch = _prepare_joint_batch(day_tokens, l0_vocab, l1_vocab, device)
            if batch is None:
                continue

            token_ids, bucket_idxs, level_ids, padding_mask, l0_targets, l1_targets = (
                batch
            )
            l0_logits, l1_logits = model(
                token_ids, bucket_idxs, level_ids, padding_mask
            )

            loss = _joint_loss(
                l0_logits,
                l1_logits,
                l0_targets,
                l1_targets,
                level_ids,
                bucket_idxs,
            )

            if training and optimiser is not None:
                optimiser.zero_grad()
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimiser.step()

            total_loss += loss.item()
            n_batches += 1

    return _epoch_loss(total_loss, n_batches, "HMT", training)


def _prepare_joint_batch(
    day_tokens: list[dict],
    l0_vocab: Vocab,
    l1_vocab: Vocab,
    device: str,
) -> tuple | None:
    """
    Build a joint L0+L1 batch from one day's tokens.

    Require actual L0 and live L1 targets. A retired cluster encodes as PAD.
    Each token gets a level_id: 0=L0/SOD/EOD, 1=L1.
    """
    rows = [t for t in day_tokens if t["level"] in ("SOD", "EOD", "L0", "L1")]
    token_ids = []
    bucket_ids = []
    level_ids = []
    l0_targets = []
    l1_targets = []

    for t in rows:
        lvl = t["level"]
        bucket = t["bucket_idx"]
        if lvl in ("SOD", "EOD", "L0"):
            idx = l0_vocab.encode(t["token_id"])
            token_ids.append(idx)
            bucket_ids.append(bucket)
            level_ids.append(0)
            l0_targets.append(idx)
            l1_targets.append(PAD_IDX)  # ignored at loss time
        else:  # L1
            idx = l1_vocab.encode(t["token_id"])
            token_ids.append(idx)
            bucket_ids.append(bucket)
            level_ids.append(1)
            l0_targets.append(PAD_IDX)  # ignored at loss time
            l1_targets.append(idx)

    if not all(
        any(idx not in _NO_MASK for idx in target)
        for target in (l0_targets, l1_targets)
    ):
        return None

    t_tok = torch.tensor([token_ids], dtype=torch.long, device=device)
    t_bkt = torch.tensor([bucket_ids], dtype=torch.long, device=device)
    t_lvl = torch.tensor([level_ids], dtype=torch.long, device=device)
    t_pad = torch.zeros((1, len(rows)), dtype=torch.bool, device=device)
    t_l0 = torch.tensor([l0_targets], dtype=torch.long, device=device)
    t_l1 = torch.tensor([l1_targets], dtype=torch.long, device=device)

    return t_tok, t_bkt, t_lvl, t_pad, t_l0, t_l1


def _joint_loss(
    l0_logits: torch.Tensor,  # (1, T, V_l0)
    l1_logits: torch.Tensor,  # (1, T, V_l1)
    l0_targets: torch.Tensor,  # (1, T)
    l1_targets: torch.Tensor,  # (1, T)
    level_ids: torch.Tensor,  # (1, T)
    bucket_idxs: torch.Tensor,  # (1, T)
) -> torch.Tensor:
    """
    L_total = CE(L0) + mean_i[ P̂(L0=c_i) · CE(L1_i | L0=c_i) ]

    P̂ is the softmax mass on the actual L0 class at the same-bucket L0
    token (else the nearest preceding L0). No more hard-coded weight of 1.0.
    """
    l0_pos = (level_ids[0] == 0).nonzero(as_tuple=True)[0]
    l1_pos = (level_ids[0] == 1).nonzero(as_tuple=True)[0]

    l0_loss = torch.tensor(0.0, device=l0_logits.device)

    if l0_pos.numel() > 0:
        tgt = l0_targets[0, l0_pos]
        valid = tgt != PAD_IDX
        if valid.any():
            l0_loss = nn.functional.cross_entropy(
                l0_logits[0, l0_pos[valid]], tgt[valid]
            )

    if l1_pos.numel() == 0:
        return l0_loss

    l0_by_bucket: dict[int, int] = {}
    for p in l0_pos.tolist():
        if int(l0_targets[0, p]) != PAD_IDX:
            l0_by_bucket[int(bucket_idxs[0, p])] = p

    weighted = []
    for p in l1_pos.tolist():
        tgt = l1_targets[0, p]
        if int(tgt) == PAD_IDX:
            continue
        ce = nn.functional.cross_entropy(
            l1_logits[0, p].unsqueeze(0), tgt.unsqueeze(0), reduction="mean"
        )
        pair = l0_by_bucket.get(int(bucket_idxs[0, p]))
        if pair is None:
            earlier = [
                q for q in l0_pos.tolist() if q < p and int(l0_targets[0, q]) != PAD_IDX
            ]
            pair = earlier[-1] if earlier else None
        if pair is None:
            weight = torch.tensor(1.0, device=l0_logits.device)
        else:
            actual = l0_targets[0, pair]
            weight = torch.softmax(l0_logits[0, pair], dim=-1)[actual]
        weighted.append(ce * weight)

    l1_loss = (
        torch.stack(weighted).mean()
        if weighted
        else torch.tensor(0.0, device=l0_logits.device)
    )
    return l0_loss + l1_loss

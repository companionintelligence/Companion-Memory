# Asks Lifecycle

## Story: Ask state machine and terminal states

> As a user, I want every ask to move only along legal forward transitions and treat answered, declined, and expired as absorbing terminal states.

### Terminal ask states are absorbing and answering can expire

Sent asks move to delivered, delivered/under_review/answering can expire, and answered/declined/expired never transition again.

```quint
type AskMode = Sent | Delivered | UnderReview | Answering | Answered | Declined | Expired
type AskState = { mode: AskMode }

pure val initial: AskState = { mode: Sent }

pure def canDeliver(s: AskState): bool = s.mode == Sent
pure def deliver(s: AskState): AskState = { mode: Delivered }

pure def canApprove(s: AskState): bool = s.mode == Delivered or s.mode == UnderReview
pure def approve(s: AskState): AskState = { mode: Answering }

pure def canComplete(s: AskState): bool = s.mode == Answering
pure def complete(s: AskState): AskState = { mode: Answered }

pure def canExpire(s: AskState): bool =
  s.mode == Delivered or s.mode == UnderReview or s.mode == Answering
pure def expire(s: AskState): AskState = { mode: Expired }

pure def alwaysTerminalAbsorbing(s: AskState): bool =
  s.mode == Answered or s.mode == Declined or s.mode == Expired or s.mode == Sent or s.mode == Delivered or s.mode == UnderReview or s.mode == Answering

pure def sometimesAnswered(s: AskState): bool = s.mode == Answered
```

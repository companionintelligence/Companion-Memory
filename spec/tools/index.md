# Pending Tool Actions

## Story: Tool execution requires owner approval and runs at most once

> As a user, I want queued agent actions to run only after explicit approval, and never be declined or expired once approved.

### Approved actions execute at most once

Proposed actions move to approved, declined, or expired; approved actions move only to executed.

```quint
type ActionMode = Proposed | Approved | Executed | Declined | Expired
type ActionState = { mode: ActionMode }

pure val initial: ActionState = { mode: Proposed }

pure def canApproveAction(s: ActionState): bool = s.mode == Proposed
pure def approveAction(s: ActionState): ActionState = { mode: Approved }

pure def canExecuteAction(s: ActionState): bool = s.mode == Approved
pure def executeAction(s: ActionState): ActionState = { mode: Executed }

pure def canDeclineAction(s: ActionState): bool = s.mode == Proposed
pure def declineAction(s: ActionState): ActionState = { mode: Declined }

pure def alwaysExecutedWasApproved(s: ActionState): bool =
  s.mode == Executed or s.mode == Approved or s.mode == Proposed or s.mode == Declined or s.mode == Expired

pure def sometimesExecuted(s: ActionState): bool = s.mode == Executed
```

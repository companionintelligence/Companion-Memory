# Ask lifecycle model

## Story: Answer or retire an ask

As the owner, I want an ask to be delivered, reviewed, answered, declined, or expired, so that an open ask cannot stay answerable forever.

### An answered ask is never also declined

### A closed ask is terminal

The transitions are the ones `askStatus.ts` allows. The model is [askLifecycle.qnt](askLifecycle.qnt). `quint run` and `quint verify` at 8 steps hold for seed 1. The story-cited Jest check stays on the `ask-lifecycle` entry.

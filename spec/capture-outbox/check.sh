#!/usr/bin/env bash
set -eu

quint test spec/capture-outbox/recovery.qnt
quint run spec/capture-outbox/recovery.qnt --invariant=recoveryInvariant \
  --max-samples=300 --max-steps=20 --seed=0xdec17 --verbosity=1
yarn workspace @ci/fe-web test src/test/outbox.test.ts src/test/outboxReconnect.test.tsx src/test/outboxRedrain.test.tsx src/test/noteOutbox.test.ts

# Foreground capture outbox recovery

A drain that stops while it is reading a row leaves the capture queued. A follow-up trigger can send it once the first drain releases it. An upload already in flight can finish and report its outcome. If the server accepts the upload and the sidecar misses the success report, the next drain sends the original payload again and only a recorded success removes it.

The [Quint model](recovery.qnt) follows one queued row through those interleavings. The matching `abortBeforeSend` and `lostAcknowledgement` fixtures call the [shared TypeScript drain](../../frontend/apps/web/src/test/outbox.test.ts) against a simulated sidecar and appliance. The second fixture checks that the replay sends the same payload. Server deduplication, native background uploads, multi-row ordering in the model, and real devices are outside this check.

Run `bash spec/capture-outbox/check.sh` from the repository root. It needs Quint, which no workspace depends on: `make install-quint` installs the version CI pins. It checks two named model scenarios, samples 300 traces of up to 20 steps, and runs the outbox runtime suites.

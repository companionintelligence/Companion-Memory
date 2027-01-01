# Back up, restore and update a Memory appliance

An account export holds one person's information and goes back only into the same
account. A new installation gives that person a new account and refuses the file
([`UserDataPortabilityService.test.ts`](../../backend/apps/api/src/domains/portability/services/__tests__/UserDataPortabilityService.test.ts),
"refuses the same person's export from another installation, where their account
has another id"). A complete appliance snapshot also preserves uploaded files,
the database, model/corpus volumes and the encryption key needed to read
encrypted fields. Keep snapshots on a separate encrypted disk with access limited
to the appliance owner.

Memory Desktop makes neither by itself: see [Memory Desktop](#memory-desktop).

## Take a complete snapshot

Requires Python 3.10+, Docker CLI access and enough space for all persistent
stores. Run from the deployment checkout. Select the exact Compose project;
`docker compose ls` lists projects. The tool never guesses which appliance to
stop. It stops every running container in that project, copies its persistent
stores, checks the archives, then restarts only containers that were running.
Plan a maintenance window: larger stores take longer and Memory is unavailable
while the copy runs. A failed or interrupted backup starts the original
containers again and never publishes a partial snapshot as successful. On
Windows, keep the console window open until the backup ends. Closing it ends the
tool at once, and Memory stays off until the next run.

When the tool is killed or the power fails during a copy, the containers stay
stopped, also after a reboot: Docker takes them for stopped on purpose. The next
`backup`, `serve` or `update` run with the same project and destination starts
them again and deletes the unfinished copy. After such a break, run `backup`
once or start the `serve` service instead of waiting for the next scheduled run.

Connect the backup disk first, because the list of stopped containers is on it.
Without the list the tool starts nothing. It says that nothing of the project is
running and takes a snapshot of the stopped appliance.

If one of those containers doesn't start, for example because another program has
taken its port, the run fails without a snapshot. Docker's own message says why.
Every later run tries again, and `serve` does so after a minute.

Before it stops anything, the tool refuses a destination with less free space
than the last snapshot took. Free up space there or delete an old snapshot. If
your data has become much smaller since then, use a new folder: the tool compares
only with the snapshots in the folder it writes to. The first snapshot has
nothing to compare with, so check the space yourself.

Tests: `InterruptedSnapshotTests`,
`test_a_snapshot_of_an_appliance_that_is_off_says_that_it_stays_off`,
`test_a_container_that_does_not_start_is_tried_again_at_every_run` and
`test_too_little_space_is_refused_before_anything_stops` in
[`test_appliance_recovery.py`](../../scripts/backup/tests/test_appliance_recovery.py).

```bash
./scripts/backup/appliance-backup.sh --project my-memory /Volumes/MemoryBackup/snapshots
```

For a deployment with its master key in a host environment file, pass that
complete file before the destination:

```bash
./scripts/backup/appliance-backup.sh --project my-memory \
  --secrets-file /absolute/path/deployment.env /Volumes/MemoryBackup/snapshots
```

Production Compose and Hub deployments normally keep `.env.secrets` in the
`generate-secrets` or `setup-secrets` container's `/run/secrets` mount. The
snapshot includes that master and its service projections. A missing master
`AUTH_FIELD_ENCRYPTION_KEY` is a failure; per-service projections alone cannot
recover encrypted memory. Do not regenerate the key during recovery.

Each successful snapshot is a private directory containing `manifest.json`,
checksummed volume archives and, when supplied, `deployment.env`. The manifest
records storage image IDs: retain access to those images. Copies of read-only
source archives mounted at `/repo`, source code and environment files outside
the selected persistent stores are excluded. Keep the deployment's Compose
configuration and original imports separately. Docker volumes are captured. A
bind mount is captured only at a known data path: the database, object store,
model and corpus folders, the secrets mounts and the import working area
(`CI_IMPORT_WORK_DIR`, mounted at `/var/lib/ci-import`). Other bind mounts are
excluded, and the manifest records the actual stores captured. The tool supports
one complete database/object-store deployment, not a remote or replicated
database with independent writers. External PostgreSQL tablespaces require a
separate managed backup.

The earlier logical database-only tool is retained as
[`database-backup.sh`](../../scripts/backup/database-backup.sh). Its restore
procedure and scope differ; do not treat it as a complete appliance snapshot.

## Schedule snapshots and display their status

Run this under the host's existing service manager, using absolute paths and a
service account with Docker access. `--status-directory` names the dedicated
directory that receives the sanitized status copy described below:

```bash
python3 /absolute/path/Companion-Memory/scripts/backup/appliance-recovery.py serve \
  --project my-memory --interval-hours 24 --keep 7 \
  --status-directory /absolute/path/memory-backup-status \
  /Volumes/MemoryBackup/snapshots
```

`serve` attempts a snapshot immediately and then every 24 hours. It retains the
newest seven snapshot directories for this project after a successful copy;
other projects, unrelated directories and previous successful snapshots after a
failure are left alone. The oldest goes only after the new one has succeeded, so
keep room for one more than `--keep`. Preserve another copy offline. Stop the
service before an update or restore so a scheduled snapshot cannot overlap
maintenance.

When the service is stopped during a copy, it starts Memory again before it ends.
Give it three minutes for that (`TimeoutStopSec=180` in systemd) and start it
after Docker (`After=docker.service`).

Every run, scheduled or not, writes `my-memory.status.json` beside the
snapshots. That file is private to the backup directory: it names the latest
snapshot and keeps the raw error of a failed run. With `--status-directory`
(accepted by `backup`, `serve` and `update`) each run also publishes a sanitized
copy of it to that directory: the project, state, last success and failure
times, size and scope, and nothing else. Use a directory of its own, outside the
backup directory; the tool refuses one that holds anything but sanitized status
files. Mount that directory read-only into the API and set
`CI_BACKUP_STATUS_FILE` to the file inside it, for example
`/backup-status/my-memory.status.json`. Mount the directory, not the file: each
run replaces the status file, and a mount of the single file would keep showing
the old copy.

Settings → System status shows administrators the state (a last success older
than 48 hours reads as overdue), the time of the last success, the size and the
scope; other users cannot see backup status. The API never exposes snapshot
paths or raw backup errors. Read the private status file and the scheduler log
to investigate failures. A status of “complete” means archive
capture/verification succeeded; only a restore drill proves recovery.

## Restore to a separate prepared deployment

1. Copy a snapshot and its original Compose configuration to the recovery host.
   Verify its bytes before changing the target:

   ```bash
   python3 scripts/backup/appliance-recovery.py verify /absolute/path/snapshot
   ```

2. Prepare a **separate** Compose project with the same services, mount
   destinations and persistent stores, and the exact database/object-store
   image IDs from `manifest.json`. Create its containers and volumes without
   migrating or seeding them (`docker compose ... create`). Avoid using a live
   appliance as the recovery target. Target data will be replaced.

3. If the snapshot includes `deployment.env`, copy it to the deployment's
   environment path before creating the target and add `--environment-restored`
   below. Keep it private. Otherwise the secrets mount is restored directly.

4. **Isolate the recovery target before restoring.** Disable supervisors,
   sync, workers, agents and backup schedules, including those using other
   backup directories. The restore command controls only the target project.
   It cannot enforce network isolation or prevent an external restart.
   Name the target twice to acknowledge replacement.

   ```bash
   ./scripts/backup/appliance-restore.sh --project recovery-memory \
     --confirm-project recovery-memory /absolute/path/snapshot
   ```

   Every archive is checked before the target stops or changes. A different
   storage image, unmatched persistent store, missing key, corrupt archive or
   mount shared with another project is refused. If validation or stopping
   fails, some services can still be running. Check the target before retrying.
   No data is replaced until all stop commands succeed.

   Once replacement begins, the tool leaves the target stopped on success
   and failure. If extraction fails, correct the problem and repeat the whole
   restore. The original snapshot remains intact. Backups still restart the
   services they stopped.

5. **Keep the target offline.** A backup can bring back deleted messages,
   access grants, connected accounts and training permissions. Compare the
   snapshot date with each owner's separately protected record of changes.

   Use an isolated environment with matching images to reapply later
   deletions, revoked access, pauses and opt-outs for each affected owner.
   Check shared files from both accounts. Verify that an old grant no longer
   works and that resync cannot reintroduce a suppressed source. These
   changes are **manual**. A deletion receipt reporting `no_match` cannot
   prove that an older record with a different local ID has been suppressed.
   If a change cannot be reconstructed or verified, keep the affected
   services disconnected. Prior backups can retain copies.

6. Start the recovered stack using its matching images. Verify login, the
   expected memory record, an uploaded file's actual bytes, search and an
   encrypted connection. Record the date, image IDs and result. Upgrade only
   after these checks succeed. Do not point the source and recovery stacks at
   the same volumes.

## Take a snapshot before updating

This wrapper refuses to pull or start updated images until a complete snapshot
has succeeded. Supply the same files/profiles/environment as the deployment:

```bash
python3 scripts/backup/appliance-recovery.py update --project my-memory \
  /Volumes/MemoryBackup/snapshots -- \
  -f docker-compose.yml -f docker-compose.production.yml --profile production
```

It runs Compose `pull` then `up -d --wait` with a three-minute health timeout.
For a host environment deployment, supply `--secrets-file` before the backup
destination and `--env-file` after `--`. Failure retains the completed snapshot
and reports the recovery path. It never automatically starts an old image on a
newer schema: restore into a matching prepared deployment using the procedure
above. Direct Compose and Hub updates can bypass this wrapper; integrate it
with the host's update procedure. This repository cannot enforce a Hub updater
hook in another repository.

## Memory Desktop

Memory Desktop makes no backups on Windows, macOS or Linux: not on a schedule
and not before an update. A new version may change the database in place when it
starts, and that is the only copy. The app never goes back to an older version.
The update page says that no backup is made (`AppUpdatesSection.test.tsx`, "says
that an update makes no backup and what an export can do instead").

An account export doesn't replace a backup. It goes back only into the same
account of the same installation. After a lost database, or on another computer,
you get a new account and Memory refuses the file.

**Settings > Your data > Export all my data** saves one file with that account's
memories, files, graph, schedule and settings. **Import from file** on the same
page puts it back, in place of everything the account holds at that moment.
Sign-ins, API keys, MCP servers, links with other people and room scans are among
the things it leaves out. Export every account before an update all the same, and
keep the files on another disk.

The snapshot tool on this page also starts and locks on Windows, but the app
doesn't include it, run it or show its status. A restore of Memory Desktop with
it hasn't been tried on Windows, so don't rely on a snapshot until you have
restored one. From a checkout of this repository, with Python from python.org:

```powershell
py scripts\backup\appliance-recovery.py backup --project ci-server-desktop D:\MemoryBackup
```

Use Python 3.13 or newer there. It makes every snapshot folder private to you
and the computer's administrators, as `chmod` does elsewhere. Older versions may
leave it readable for everyone who uses the computer, encryption key included. A
restore needs a second Compose project with the same database image, so keep the
Memory Desktop version that the snapshot came from.

## Verify the recovery system

```bash
make test-recovery                         # unit checks; no Docker required
make test-recovery-docker                  # real isolated restore, then cleanup
```

The real drill creates labelled, disposable source and target projects and
checks a PostgreSQL record, binary uploaded file and master key after restore.
It removes its containers and volumes on completion. Set
`CI_RECOVERY_DATABASE_IMAGE` to a pinned compatible appliance database image
when `ci/database:latest` is unavailable. Each appliance still needs a restore
drill against its own deployment configuration and external stores.

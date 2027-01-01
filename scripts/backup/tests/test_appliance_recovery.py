import contextlib
import errno
import importlib.util
import io
import json
import os
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).parents[1] / "appliance-recovery.py"
SPEC = importlib.util.spec_from_file_location("recovery", SCRIPT)
recovery = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(recovery)

UNIX_ONLY = unittest.skipIf(os.name == "nt", "needs Unix signals, modes or symlinks")


def container(name, *, running=True, mounts=None):
    return {
        "Id": name,
        "Image": "sha256:fixture",
        "Config": {
            "Image": "fixture:1",
            "Labels": {"com.docker.compose.service": name},
        },
        "State": {"Running": running},
        "Mounts": mounts or [],
    }


def mount(name, destination, *, rw=True, kind="volume"):
    return {
        "Type": kind,
        "Name": name,
        "Source": name if kind == "volume" else "/host/" + name,
        "Destination": destination,
        "RW": rw,
    }


def archive(path, name="./fixture", data=b"original", *, link=None):
    with tarfile.open(path, "w:gz") as handle:
        info = tarfile.TarInfo(name)
        if link:
            info.type = tarfile.SYMTYPE
            info.linkname = link
            handle.addfile(info)
        else:
            info.size = len(data)
            handle.addfile(info, io.BytesIO(data))


def link_archive(path, *links):
    """Symbolic links, or the kind of link given as a third value."""
    with tarfile.open(path, "w:gz") as handle:
        for name, target, *kind in links:
            info = tarfile.TarInfo(name)
            info.type = kind[0] if kind else tarfile.SYMTYPE
            info.linkname = target
            handle.addfile(info)


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.items = [
            container("api"),
            container("database", mounts=[mount("db", "/var/lib/postgresql")]),
            container("object-store", mounts=[mount("objects", "/data/objects")]),
            container(
                "generate-secrets",
                running=False,
                mounts=[mount("secrets", "/run/secrets")],
            ),
        ]
        inventory = patch.object(recovery, "all_containers", return_value=self.items)
        self.inventory = inventory.start()
        self.addCleanup(inventory.stop)

    def capture(self, entry, path):
        if entry["service"] == "generate-secrets":
            archive(path, "./.env.secrets", b"AUTH_FIELD_ENCRYPTION_KEY=fixture\n")
        else:
            archive(path)

    def make_snapshot(self, **kwargs):
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker"),
            patch.object(recovery, "capture", side_effect=self.capture),
        ):
            return recovery.backup("fixture", self.root, **kwargs)

    def test_shared_store_is_refused_before_stopping_or_capturing(self):
        outsider = container(
            "other-project", mounts=[mount("db", "/var/lib/postgresql")]
        )
        self.inventory.return_value = [*self.items, outsider]
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker") as docker,
            patch.object(recovery, "capture") as capture,
        ):
            with self.assertRaisesRegex(ValueError, "shared with another project"):
                recovery.backup("fixture", self.root)
        docker.assert_not_called()
        capture.assert_not_called()
        self.assertEqual(list(self.root.glob("*.partial")), [])
        self.assertEqual(
            json.loads((self.root / "fixture.status.json").read_text())["state"],
            "failed",
        )

    def test_destination_inside_captured_bind_store_is_refused_before_stop(self):
        self.items[2]["Mounts"] = [
            {
                **mount("objects", "/data/objects", kind="bind"),
                "Source": str(self.root),
            }
        ]
        nested = self.root / "nested-backups"
        nested.mkdir()
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker") as docker,
            patch.object(recovery, "capture") as capture,
        ):
            with self.assertRaisesRegex(ValueError, "inside a captured data store"):
                recovery.backup("fixture", nested)
        docker.assert_not_called()
        capture.assert_not_called()
        self.assertEqual(list(nested.glob("*.partial")), [])

    @UNIX_ONLY
    def test_dedicated_status_directory_has_sanitized_atomic_updates(self):
        with tempfile.TemporaryDirectory() as outside:
            status_dir = Path(outside) / "status"
            snapshot = self.make_snapshot(status_directory=status_dir)
            public_file = status_dir / "fixture.status.json"
            # An open directory follows each replacement, unlike a bind mount
            # of the original JSON inode. Docker exercises this in the real drill.
            directory = os.open(status_dir, os.O_RDONLY)
            self.addCleanup(os.close, directory)
            with os.fdopen(
                os.open(public_file.name, os.O_RDONLY, dir_fd=directory)
            ) as handle:
                first = json.load(handle)
            inode = public_file.stat().st_ino
            self.assertEqual(first["state"], "complete")
            self.assertNotIn("snapshot", first)
            self.assertNotIn(str(snapshot), json.dumps(first))
            self.assertEqual(public_file.stat().st_mode & 0o777, 0o644)
            recovery.write_status(
                self.root,
                "fixture",
                {
                    **first,
                    "state": "failed",
                    "error": "private /secret/path",
                    "snapshot": str(snapshot),
                },
                status_dir,
            )
            self.assertNotEqual(public_file.stat().st_ino, inode)
            with os.fdopen(
                os.open(public_file.name, os.O_RDONLY, dir_fd=directory)
            ) as handle:
                second = json.load(handle)
            self.assertEqual(second["state"], "failed")
            self.assertNotIn("error", second)
            self.assertNotIn("snapshot", second)
            self.assertEqual(set(second) - recovery.PUBLIC_STATUS_KEYS, set())
            self.assertIn(
                "private /secret/path", (self.root / public_file.name).read_text()
            )

    def test_status_directory_cannot_expose_snapshots_or_unrelated_files(self):
        for status in [self.root, self.root.parent, self.root / "status"]:
            with (
                self.subTest(path=status),
                self.assertRaisesRegex(ValueError, "dedicated status"),
            ):
                recovery.prepare_status_directory(status, self.root)
        with tempfile.TemporaryDirectory() as outside:
            status_dir = Path(outside)
            (status_dir / "private.env").write_text("SECRET=private")
            with self.assertRaisesRegex(ValueError, "only sanitized"):
                recovery.prepare_status_directory(status_dir, self.root)

    def test_backup_includes_objects_database_encryption_root_and_status(self):
        snapshot = self.make_snapshot()
        manifest = recovery.load_manifest(snapshot)
        self.assertEqual(
            {m["service"] for m in manifest["mounts"]},
            {"database", "object-store", "generate-secrets"},
        )
        self.assertTrue(manifest["encryption_root_included"])
        status = json.loads((self.root / "fixture.status.json").read_text())
        self.assertEqual(status["state"], "complete")
        self.assertEqual(status["snapshot"], snapshot.name)
        if os.name != "nt":
            self.assertEqual(snapshot.stat().st_mode & 0o777, 0o700)

    def test_a_second_run_is_refused_until_the_first_has_finished(self):
        with recovery.lock(self.root, "fixture"):
            with self.assertRaisesRegex(ValueError, "already running"):
                with recovery.lock(self.root, "fixture"):
                    pass
            with recovery.lock(self.root, "another"):
                pass
        with recovery.lock(self.root, "fixture"):
            pass

    def test_docker_output_is_read_as_utf8_on_every_system(self):
        # Docker prints UTF-8. Windows Python would read it in the code page of the system.
        path = "C:\\Users\\Zoë Čapek\\Memory"
        script = f"import sys; sys.stdout.buffer.write({json.dumps([path], ensure_ascii=False).encode()!r})"
        with patch.object(
            recovery,
            "docker",
            side_effect=lambda *_, **kw: subprocess.run(
                [sys.executable, "-c", script], check=True, **kw
            ),
        ):
            self.assertEqual(recovery.docker_json("inspect", "api"), [path])

    def test_stops_database_last_and_restarts_only_original_running_containers(self):
        events = []
        with patch.object(
            recovery, "docker", side_effect=lambda *a, **kw: events.append(a)
        ):
            with recovery.stopped(self.items):
                events.append(("capture",))
        stops = [e[3] for e in events if e[0] == "stop"]
        starts = [e[1] for e in events if e[0] == "start"]
        self.assertEqual(stops[-1], "database")
        self.assertEqual(starts[0], "database")
        self.assertNotIn("generate-secrets", starts)
        self.assertEqual(set(starts), set(stops))

    def test_backup_failure_resumes_original_stack_and_never_publishes_partial(self):
        calls = []
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(
                recovery, "docker", side_effect=lambda *a, **kw: calls.append(a)
            ),
            patch.object(recovery, "capture", side_effect=RuntimeError("disk full")),
        ):
            with self.assertRaisesRegex(RuntimeError, "disk full"):
                recovery.backup("fixture", self.root)
        self.assertTrue(any(c[0] == "start" for c in calls))
        self.assertEqual(list(self.root.glob("*.partial")), [])
        self.assertEqual(
            json.loads((self.root / "fixture.status.json").read_text())["state"],
            "failed",
        )

    def test_a_full_disk_never_keeps_the_partial_copy(self):
        full = OSError(errno.ENOSPC, "No space left on device")
        write = recovery.atomic_json

        def write_to_full_disk(path, value, **kwargs):
            if list(self.root.glob(".*.partial")):
                raise full
            write(path, value, **kwargs)

        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker"),
            patch.object(recovery, "capture", side_effect=full),
            patch.object(recovery, "atomic_json", side_effect=write_to_full_disk),
        ):
            with self.assertRaisesRegex(OSError, "No space left"):
                recovery.backup("fixture", self.root)
        self.assertEqual(list(self.root.glob(".*.partial")), [])
        status = json.loads((self.root / "fixture.status.json").read_text())
        self.assertEqual(status["state"], "failed")
        self.assertIn("No space left", status["error"])

    def test_a_snapshot_removes_only_its_own_projects_unfinished_copies(self):
        stamp = "20261229T020000.000000Z"
        for name in [
            f".fixture-{stamp}.partial",
            f".fixture-two-{stamp}.partial",
            ".fixture-notes.partial",
            f"fixture-{stamp}",
        ]:
            (self.root / name).mkdir()
            (self.root / name / "000.tar.gz").write_bytes(b"data")
        snapshot = self.make_snapshot()
        self.assertEqual(
            {path.name for path in self.root.iterdir() if path.is_dir()},
            {
                f".fixture-two-{stamp}.partial",
                ".fixture-notes.partial",
                f"fixture-{stamp}",
                snapshot.name,
            },
        )

    def test_too_little_space_is_refused_before_anything_stops(self):
        self.make_snapshot()
        size = json.loads((self.root / "fixture.status.json").read_text())["bytes"]
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker") as docker,
            patch.object(recovery.shutil, "disk_usage") as usage,
        ):
            usage.return_value.free = size - 1
            with self.assertRaisesRegex(
                ValueError, "Not enough space.*Free up space or delete an old snapshot"
            ):
                recovery.backup("fixture", self.root)
        docker.assert_not_called()
        status = json.loads((self.root / "fixture.status.json").read_text())
        self.assertEqual(status["state"], "failed")
        self.assertEqual(status["bytes"], size)

    def test_containers_stay_on_record_until_every_one_runs_again(self):
        marker = recovery.stopped_marker(self.root, "fixture")
        calls = []

        def docker(*args, **_):
            calls.append((args[0], args[-1], marker.exists()))
            if args[0] == "start" and args[-1] == "api":
                raise subprocess.CalledProcessError(1, args)

        with patch.object(recovery, "docker", side_effect=docker):
            with self.assertRaisesRegex(RuntimeError, "Could not restart.*api"):
                with recovery.stopped(self.items, marker=marker):
                    pass
        self.assertTrue(all(recorded for _, _, recorded in calls))
        self.assertEqual(calls.count(("start", "api", True)), 2)
        self.assertTrue(marker.exists())
        with patch.object(recovery, "docker"):
            with recovery.stopped(self.items, marker=marker):
                pass
        self.assertFalse(marker.exists())

    def test_next_snapshot_starts_only_what_the_last_one_left_stopped(self):
        marker = recovery.stopped_marker(self.root, "fixture")
        for item in self.items:
            item["State"]["StartedAt"] = "before"
        marker.write_text(
            json.dumps({name: "before" for name in ["database", "api", "gone"]})
        )
        # Stopped by the interrupted run, except for the api, which has run since.
        for item, started_at in zip(
            self.items[:3], ["after", "before", "before"], strict=True
        ):
            item["State"] = {"Running": False, "StartedAt": started_at}
        calls = []
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(
                recovery, "docker", side_effect=lambda *a, **_: calls.append(a)
            ),
            patch.object(recovery, "capture", side_effect=self.capture),
        ):
            recovery.backup("fixture", self.root)
        self.assertEqual(calls, [("start", "database")])
        self.assertFalse(marker.exists())

    def test_a_container_that_does_not_start_is_tried_again_at_every_run(self):
        # For example because another program has taken its port in the meantime.
        marker = recovery.stopped_marker(self.root, "fixture")
        marker.write_text('{"database": "before", "api": "before"}')
        states = {item["Id"]: item["State"] for item in self.items}
        for name in ["database", "api"]:
            states[name].update(Running=False, StartedAt="before")
        broken = {"api"}
        calls = []

        def docker(command, *arguments, **_):
            name = arguments[-1]
            calls.append((command, name))
            if command == "start" and name in broken:
                raise subprocess.CalledProcessError(1, command)
            states[name]["Running"] = command == "start"
            if command == "start":
                states[name]["StartedAt"] = "after"

        def run():
            calls.clear()
            with (
                patch.object(recovery, "containers", return_value=self.items),
                patch.object(recovery, "docker", side_effect=docker),
                patch.object(recovery, "capture", side_effect=self.capture),
            ):
                recovery.backup("fixture", self.root)

        for _ in range(2):
            with self.assertRaisesRegex(RuntimeError, "Could not start.*: api"):
                run()
            self.assertNotIn("stop", [command for command, _ in calls])
            self.assertTrue(states["database"]["Running"])
            self.assertTrue(marker.exists())
            status = json.loads((self.root / "fixture.status.json").read_text())
            self.assertEqual(status["state"], "failed")
        broken.clear()
        run()
        self.assertTrue(states["api"]["Running"])
        self.assertFalse(marker.exists())
        status = json.loads((self.root / "fixture.status.json").read_text())
        self.assertEqual(status["state"], "complete")

    def test_a_snapshot_of_an_appliance_that_is_off_says_that_it_stays_off(self):
        # After a power cut, the marker may be on a backup disk that is not connected.
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            self.make_snapshot()
        self.assertEqual(errors.getvalue(), "")
        for item in self.items:
            item["State"]["Running"] = False
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            self.make_snapshot()
        self.assertIn("Nothing of fixture is running", errors.getvalue())

    def run_main_and_stop(self, command, docker, *more_signals):
        """The program, told to stop during the copy and again before Memory starts."""
        for number in recovery.STOP_SIGNALS:
            self.addCleanup(signal.signal, number, signal.getsignal(number))
        send, held = signal.raise_signal, recovery.signals_held

        def held_after_more_signals():
            for number in more_signals:
                send(number)
            return held()

        arguments = ["recovery", command, "--project", "fixture", str(self.root)]
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker", side_effect=docker),
            patch.object(
                recovery, "capture", side_effect=lambda *_: send(signal.SIGTERM)
            ),
            patch.object(recovery, "signals_held", side_effect=held_after_more_signals),
            patch.object(recovery.time, "sleep", side_effect=AssertionError("goes on")),
            patch.object(sys, "argv", arguments),
            # How the program ends itself, which would end the tests too.
            patch.object(signal, "raise_signal"),
        ):
            return recovery.main()

    def test_more_signals_to_stop_do_not_keep_memory_off(self):
        # A closed terminal or a shutdown can send several within a millisecond.
        calls = []
        code = self.run_main_and_stop(
            "backup",
            lambda *a, **_: calls.append(a[0]),
            signal.SIGTERM,
            signal.SIGINT,
        )
        self.assertEqual(code, 130)
        self.assertEqual(calls, ["stop"] * 3 + ["start"] * 3)
        self.assertFalse(recovery.stopped_marker(self.root, "fixture").exists())

    def test_a_service_told_to_stop_ends_even_when_memory_does_not_start(self):
        def docker(*arguments, **_):
            if arguments[0] == "start":
                raise subprocess.CalledProcessError(1, arguments)

        self.assertEqual(self.run_main_and_stop("serve", docker), 1)
        self.assertTrue(recovery.stopped_marker(self.root, "fixture").exists())

    def test_a_marker_cut_short_does_not_block_the_next_snapshot(self):
        recovery.stopped_marker(self.root, "fixture").write_text('{"data')
        self.make_snapshot()
        self.assertFalse(recovery.stopped_marker(self.root, "fixture").exists())

    def test_restore_forgets_what_an_interrupted_snapshot_left_stopped(self):
        snapshot = self.make_snapshot()
        marker = recovery.stopped_marker(self.root, "fixture")
        marker.write_text('{"database": "before"}')
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker", side_effect=RuntimeError("no Docker")),
        ):
            with self.assertRaisesRegex(RuntimeError, "no Docker"):
                recovery.restore("fixture", snapshot, "fixture")
        self.assertFalse(marker.exists())

    def test_schedule_tries_again_soon_while_containers_are_still_stopped(self):
        class Slept(Exception):
            pass

        def interval(stopped):
            marker = recovery.stopped_marker(self.root, "fixture")
            marker.write_text("{}") if stopped else marker.unlink(missing_ok=True)
            arguments = ["recovery", "serve", "--project", "fixture", str(self.root)]
            with (
                patch.object(recovery, "backup", side_effect=RuntimeError("no Docker")),
                patch.object(recovery, "STOP_SIGNALS", []),
                patch.object(recovery.time, "sleep", side_effect=Slept) as sleep,
                patch.object(sys, "argv", arguments),
                self.assertRaises(Slept),
            ):
                recovery.main()
            return sleep.call_args.args[0]

        self.assertEqual(interval(stopped=True), 60)
        self.assertEqual(interval(stopped=False), 24 * 3600)

    def test_restore_does_not_restart_services_with_old_permissions(self):
        snapshot = self.make_snapshot()
        events = []
        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(
                recovery, "docker", side_effect=lambda *a, **kw: events.append(a)
            ),
            patch.object(recovery.subprocess, "Popen") as unpack,
        ):
            unpack.return_value.wait.return_value = 0
            recovery.restore("target", snapshot, "target")
        self.assertEqual(unpack.call_count, 3)
        self.assertCountEqual(
            [call[-1] for call in events if call[0] == "stop"],
            ["api", "database", "object-store"],
        )
        self.assertFalse(any(call[0] in {"start", "restart"} for call in events))

    def test_restore_tells_operator_to_reapply_revocations_offline(self):
        args = [
            "recovery",
            "restore",
            "--project",
            "target",
            "--confirm-project",
            "target",
            str(self.root),
        ]
        output = io.StringIO()
        with (
            patch.object(sys, "argv", args),
            patch.object(recovery, "restore"),
            patch.object(recovery.signal, "signal"),
            patch.object(recovery.os, "umask"),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(recovery.main(), 0)
        self.assertIn("stopped", output.getvalue())
        self.assertIn("offline", output.getvalue())
        self.assertIn("revocations", output.getvalue())

    def test_partial_stop_does_not_claim_the_target_is_offline(self):
        snapshot = self.make_snapshot()
        errors = io.StringIO()
        events = []

        def stop(*args, **_):
            events.append(args[0])
            if len(events) == 2:
                raise RuntimeError("stop failed")

        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker", side_effect=stop),
            contextlib.redirect_stderr(errors),
            self.assertRaisesRegex(RuntimeError, "stop failed"),
        ):
            recovery.restore("target", snapshot, "target")
        self.assertEqual(events, ["stop", "stop"])
        self.assertIn("may still be running", errors.getvalue())
        self.assertNotIn("target remains stopped", errors.getvalue())

    def test_restore_failure_leaves_target_stopped_and_preserves_exception(self):
        events = []
        with patch.object(
            recovery, "docker", side_effect=lambda *a, **kw: events.append(a)
        ):
            with self.assertRaisesRegex(RuntimeError, "restore failed"):
                with recovery.stopped(self.items, resume_after_backup=False):
                    raise RuntimeError("restore failed")
        self.assertFalse(any(e[0] == "start" for e in events))

    def test_no_master_key_cannot_be_marked_complete(self):
        def capture_without_key(entry, path):
            archive(path)

        with (
            patch.object(recovery, "containers", return_value=self.items),
            patch.object(recovery, "docker"),
            patch.object(recovery, "capture", side_effect=capture_without_key),
        ):
            with self.assertRaisesRegex(ValueError, "No master encryption key"):
                recovery.backup("fixture", self.root)
        self.assertFalse(
            any(p.name.startswith("fixture-") for p in self.root.iterdir())
        )

    def test_explicit_environment_key_is_included_and_verified(self):
        secrets = self.root / "source.env"
        secrets.write_text("AUTH_FIELD_ENCRYPTION_KEY=fixture\n")
        with (
            patch.object(recovery, "containers", return_value=self.items[:3]),
            patch.object(recovery, "docker"),
            patch.object(recovery, "capture", side_effect=self.capture),
        ):
            snapshot = recovery.backup("fixture", self.root, secrets)
        self.assertIn("deployment_env", recovery.load_manifest(snapshot))
        (snapshot / "deployment.env").write_text("modified")
        with self.assertRaisesRegex(ValueError, "environment file failed"):
            recovery.load_manifest(snapshot)

    def test_modified_archive_is_rejected_before_any_target_operation(self):
        snapshot = self.make_snapshot()
        first = json.loads((snapshot / "manifest.json").read_text())["mounts"][0][
            "archive"
        ]
        (snapshot / first).write_bytes(b"tampered")
        with patch.object(recovery, "containers") as target:
            with self.assertRaisesRegex(ValueError, "checksum"):
                recovery.restore("target", snapshot, "target")
            target.assert_not_called()

    def test_archive_traversal_and_external_links_are_rejected(self):
        for name, link in [
            ("../escape", None),
            ("/escape", None),
            ("safe", "../../escape"),
            ("safe", "/etc/passwd"),
        ]:
            with self.subTest(name=name, link=link):
                path = self.root / "bad.tar.gz"
                archive(path, name, link=link)
                with self.assertRaises(ValueError):
                    recovery.validate_tar(path)

    def test_links_inside_a_downloaded_model_cache_are_accepted(self):
        # huggingface_hub, which downloads the labeling model into the hbpe-models volume, keeps
        # each file under blobs/ and links to it from the folder of its version.
        version = "./qwen/models--unsloth--Qwen/snapshots/0a1b2c"
        path = self.root / "models.tar.gz"
        link_archive(
            path,
            (f"{version}/model.gguf", "../../blobs/9f8e7d"),
            (f"{version}/vision/model.gguf", "../../../blobs/6c5b4a"),
            ("./current", "qwen/models--unsloth--Qwen"),
            ("./copy.gguf", "qwen/models--unsloth--Qwen/blobs/9f8e7d", tarfile.LNKTYPE),
        )
        recovery.validate_tar(path)

    def test_links_that_can_leave_their_store_are_refused(self):
        for case, links in {
            "one step too many": [("a/b/link", "../../../etc/passwd")],
            "out and back in": [("a/link", "../../restore-data/a/file")],
            "up from another link": [("a/top", ".."), ("link", "a/top/../etc/passwd")],
            "stored below another link": [("a/top", ".."), ("a/top/link", "../etc")],
            "up from below another link": [
                ("folder", "a"),
                ("a/top", ".."),
                ("link", "folder/top/../etc/passwd"),
            ],
            "stored below a folder behind another link": [
                ("folder", "a"),
                ("a/top", ".."),
                ("folder/top/link", "../etc"),
            ],
            # It names its target from the top of the store, so it never has to step up.
            "a hard link that steps up": [("a/b/link", "../file", tarfile.LNKTYPE)],
            # It is the other link once more, at a place from where that one leads out.
            "a hard link to another link": [
                ("a/b/top", "../.."),
                ("out", "a/b/top", tarfile.LNKTYPE),
            ],
            "a hard link to another link, through a third": [
                ("folder", "a/b"),
                ("a/b/top", "../.."),
                ("out", "folder/top", tarfile.LNKTYPE),
            ],
        }.items():
            with self.subTest(case):
                path = self.root / "bad.tar.gz"
                link_archive(path, *links)
                with self.assertRaisesRegex(ValueError, "external link"):
                    recovery.validate_tar(path)

    def test_corrupt_gzip_trailer_is_rejected(self):
        path = self.root / "bad.tar.gz"
        archive(path)
        data = bytearray(path.read_bytes())
        data[-8] ^= 255
        path.write_bytes(data)
        with self.assertRaises((OSError, EOFError, tarfile.TarError)):
            recovery.validate_tar(path)

    def test_sources_and_readonly_original_exports_are_excluded(self):
        self.items[0]["Mounts"] = [
            mount("code", "/app", kind="bind"),
            mount("exports", "/repo", kind="bind", rw=False),
            mount("imports", "/var/lib/ci-import", kind="bind"),
        ]
        sources = [m["mount"]["Source"] for m in recovery.data_mounts(self.items)]
        self.assertNotIn("/host/code", sources)
        self.assertNotIn("/host/exports", sources)
        self.assertIn("/host/imports", sources)

    def test_shared_volume_is_captured_once_using_writable_generator(self):
        self.items[0]["Mounts"] = [mount("secrets", "/run/secrets", rw=False)]
        found = [
            m
            for m in recovery.data_mounts(self.items)
            if m["mount"]["Name"] == "secrets"
        ]
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["service"], "generate-secrets")

    def test_shared_writable_mount_keeps_its_service_in_any_listing_order(self):
        shared = mount("imports", "/var/lib/ci-import")
        api = container("api", mounts=[shared])
        worker = container("worker", mounts=[shared])

        def recorded(items):
            return {
                (m["service"], m["destination"])
                for m in recovery.data_mounts(items)
                if m["mount"]["Name"] == "imports"
            }

        expected = {("api", "/var/lib/ci-import")}
        self.assertEqual(recorded([*self.items, api, worker]), expected)
        self.assertEqual(recorded([*self.items, worker, api]), expected)

    @UNIX_ONLY
    def test_destination_refuses_the_home_directory_reached_through_a_symlink(self):
        real = self.root / "real-home"
        real.mkdir()
        alias = self.root / "home-alias"
        alias.symlink_to(real)
        with patch.dict(os.environ, {"HOME": str(alias)}):
            with self.assertRaisesRegex(ValueError, "dedicated backup directory"):
                recovery.destination(str(real))

    def test_missing_object_store_refuses_incomplete_backup(self):
        with self.assertRaisesRegex(ValueError, "object-store"):
            recovery.data_mounts(self.items[:2])

    def test_restore_requires_exact_target_confirmation(self):
        with patch.object(recovery, "containers") as target:
            with self.assertRaisesRegex(ValueError, "confirm-project"):
                recovery.restore("target", self.root, "another")
            target.assert_not_called()

    def test_prune_only_removes_own_verified_format_directories(self):
        for name, project in [
            ("fixture-1", "fixture"),
            ("fixture-2", "fixture"),
            ("fixture-other", "another"),
        ]:
            path = self.root / name
            path.mkdir()
            (path / "manifest.json").write_text(
                json.dumps({"schema": 1, "project": project})
            )
        unrelated = self.root / "fixture-unrelated"
        unrelated.mkdir()
        recovery.prune(self.root, "fixture", 1)
        self.assertFalse((self.root / "fixture-1").exists())
        self.assertTrue((self.root / "fixture-2").exists())
        self.assertTrue((self.root / "fixture-other").exists())
        self.assertTrue(unrelated.exists())

    def test_update_selects_explicit_compose_configuration_only(self):
        self.assertEqual(
            recovery.update_options(
                [
                    "--",
                    "-f",
                    "compose.yml",
                    "--profile=production",
                    "--env-file",
                    "deployment.env",
                ]
            ),
            [
                "-f",
                "compose.yml",
                "--profile",
                "production",
                "--env-file",
                "deployment.env",
            ],
        )
        for values in [
            [],
            ["--profile", "production"],
            ["-f"],
            ["-f", "--profile"],
            ["-f", "compose.yml", "down"],
            ["--project-name=another", "-f", "compose.yml"],
        ]:
            with self.subTest(values=values), self.assertRaises(ValueError):
                recovery.update_options(values)


# A stand-in for the docker command that keeps its containers as files. The command named in
# the file "hang" does its work, or for a stop leaves that to the "daemon", and then waits.
DOCKER = """#!{python}
import io, json, subprocess, sys, tarfile, time
from pathlib import Path

here = Path(__file__).parent
command, *rest = sys.argv[1:]
with (here / "calls").open("a") as calls:
    calls.write(command + " " + rest[-1] + "\\n")
hang = (here / "hang").read_text() == command
running = here / "running" / rest[-1]
if command == "ps":
    print("\\n".join(item["Id"] for item in json.loads((here / "items").read_text())))
elif command == "inspect":
    items = json.loads((here / "items").read_text())
    for item in items:
        item["State"]["Running"] = (here / "running" / item["Id"]).exists()
    print(json.dumps(items))
elif command == "stop" and hang:
    daemon = "import pathlib, sys, time; time.sleep(1); pathlib.Path(sys.argv[1]).unlink()"
    subprocess.Popen([sys.executable, "-c", daemon, str(running)], start_new_session=True)
elif command == "stop":
    running.unlink()
elif command == "start":
    running.touch()
elif command == "restart":
    while running.exists():
        time.sleep(0.05)
    running.touch()
elif command == "cp":
    data = b"AUTH_FIELD_ENCRYPTION_KEY=fixture\\n"
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
        info = tarfile.TarInfo(".env.secrets")
        info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
if hang:
    sys.stdout.flush()
    (here / "hanging").touch()
    time.sleep(60)
"""


@UNIX_ONLY
class InterruptedSnapshotTests(unittest.TestCase):
    """The real program, stopped or killed while Memory is switched off for the copy."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "snapshots"
        self.docker = Path(temp.name) / "docker"
        (self.docker / "running").mkdir(parents=True)
        items = [
            container("api"),
            container("database", mounts=[mount("db", "/var/lib/postgresql")]),
            container("object-store", mounts=[mount("objects", "/data/objects")]),
            container("generate-secrets", mounts=[mount("secrets", "/run/secrets")]),
        ]
        for name in ["api", "database", "object-store"]:
            (self.docker / "running" / name).touch()
        for item in items:
            item["State"]["StartedAt"] = "2026-12-29T02:00:00Z"
        (self.docker / "items").write_text(json.dumps(items))
        program = self.docker / "docker"
        program.write_text(DOCKER.replace("{python}", sys.executable))
        program.chmod(0o755)

    def run_backup(self, *, hang="", interrupt=None):
        (self.docker / "hang").write_text(hang)
        (self.docker / "hanging").unlink(missing_ok=True)
        (self.docker / "calls").write_text("")
        process = subprocess.Popen(
            [
                sys.executable,
                str(SCRIPT),
                "backup",
                "--project",
                "fixture",
                str(self.root),
            ],
            env={**os.environ, "PATH": f"{self.docker}{os.pathsep}{os.defpath}"},
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.kill)
        if interrupt is not None:
            deadline = time.monotonic() + 30
            while not (self.docker / "hanging").exists():
                self.assertLess(time.monotonic(), deadline, "never got that far")
                time.sleep(0.02)
            process.send_signal(interrupt)
        output, _ = process.communicate(timeout=60)
        return process.returncode, output

    def running(self):
        return {path.name for path in (self.docker / "running").iterdir()}

    def assert_running_again(self):
        # Later than the stand-in daemon needs to finish a stop that was cut short.
        time.sleep(1.5)
        self.assertEqual(self.running(), {"api", "database", "object-store"})

    def test_a_stopped_service_starts_memory_again(self):
        for number in [signal.SIGTERM, signal.SIGHUP, signal.SIGINT]:
            for command in ["cp", "stop"]:
                with self.subTest(number=number, command=command):
                    code, output = self.run_backup(hang=command, interrupt=number)
                    self.assert_running_again()
                    # Ended by a signal: a clean stop for a service manager, and no traceback.
                    self.assertEqual(code, -signal.SIGINT, output)
                    self.assertNotIn("Traceback", output)
                    status = json.loads((self.root / "fixture.status.json").read_text())
                    self.assertEqual(status["state"], "failed")
                    self.assertEqual(
                        {path.name for path in self.root.iterdir()},
                        {".fixture.lock", "fixture.status.json"},
                    )

    def test_the_next_snapshot_repairs_one_that_was_killed(self):
        self.run_backup(hang="cp", interrupt=signal.SIGKILL)
        self.assertEqual(self.running(), set())
        code, output = self.run_backup()
        self.assertEqual(code, 0, output)
        self.assertEqual(self.running(), {"api", "database", "object-store"})
        calls = (self.docker / "calls").read_text().splitlines()
        starts = [call for call in calls if call.startswith(("start", "stop"))]
        self.assertEqual(
            starts[:3], ["start database", "start object-store", "start api"]
        )
        self.assertEqual(
            {path.name for path in self.root.iterdir() if path.name.startswith(".")},
            {".fixture.lock"},
        )


if __name__ == "__main__":
    unittest.main()

"""Offline switch regression. No launchd job, server or model is started."""
import contextlib
import hashlib
import io
import json
import plistlib
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import update


class WorkerUpdateTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.host = self.home / 'host'
        self.package = self.host / 'release/package'
        self.worker = self.package / 'examples/temporal-host/worker.mjs'
        self.worker.parent.mkdir(parents=True)
        self.worker.write_text('old')
        (self.package / 'package.json').write_text('{"name":"@krivega/agent-workflow"}')
        (self.package / 'node_modules').mkdir()
        lock = self.package / 'yarn.lock'
        lock.write_text('locked')
        plist = self.home / 'Library/LaunchAgents' / (update.LABEL + '.plist')
        plist.parent.mkdir(parents=True)
        plist.write_bytes(plistlib.dumps(dict(Label=update.LABEL, ProgramArguments=[
            'node', str(self.worker), '--run', str(self.host)])))
        (self.host / 'state').mkdir()
        self.owner = self.host / 'state/host-owner'
        self.owner.write_text('{"pid":1}')
        (self.host / 'worker.json').write_text(json.dumps(dict(projects=[],
            codexHome=str(self.home), codexBinary='/bin/false')))
        self.args = SimpleNamespace(archive=self.home / 'candidate.tgz', lockfile=lock,
                                    host=self.host, apply=True, receipt=self.home / 'result',
                                    artifacts=self.host / 'artifacts')
        self.args.receipt.write_text('{}')
        self.new_owner = dict(pid=2, id='12345678-1234-4234-8234-123456789abc')
        self.events = []
        self.state = dict(state={}, registrations={})
        self.override = {}
        self.delayed = False
        self.hook = lambda *args: None
        self.candidate()

    def candidate(self, modern=False):
        new = self.home / 'worker.mjs'
        new.write_text('updated')
        with tarfile.open(self.args.archive, 'w:gz') as tar:
            tar.add(new, 'package/examples/temporal-host/worker.mjs')
            tar.add(self.package / 'package.json', 'package/package.json')
            if modern:
                for module in ['observePollers', 'hostIdentity']:
                    tar.add(new, 'package/dist/worker/' + module + '.js')
        self.args.sha256 = hashlib.sha256(self.args.archive.read_bytes()).hexdigest()

    def switch(self, busy=False):
        commands = []
        real_run = update.subprocess.run

        def run(argv, **kwargs):
            commands.append(argv)
            if argv[0] == 'rsync':
                return real_run(argv, **kwargs)
            if update.TOOLS / 'verify-temporal.mjs' in argv and busy:
                raise RuntimeError('active workflow')
            if 'bootout' in argv:
                self.owner.unlink()
            if 'bootstrap' in argv and not self.delayed:
                self.owner.write_text(json.dumps(self.new_owner))
            if update.TOOLS / 'verify-temporal.mjs' in argv:
                self.events.append(argv)
                try:
                    self.hook(*argv)
                except update.subprocess.CalledProcessError as error:
                    return update.subprocess.CompletedProcess(argv, error.returncode, stdout='')
                return update.subprocess.CompletedProcess(argv, 0, stdout=json.dumps(dict(identity='observed', others=[]))+'\n')

        def output(*argv):
            if 'state' in argv:
                return json.dumps(self.state)
            route = dict(address='server', namespace='new' if argv[1].read_text() == 'updated' else 'old',
                         taskQueue='main', queues=['main', 'main.control'])
            if '--check-pollers' in argv:
                route.pop('queues')
                settings = hashlib.sha256((self.host / 'worker.json').read_bytes()).hexdigest()
                digest = hashlib.sha256(('["' + 'a' * 64 + '","' + settings + '"]').encode()).hexdigest()
                pairs = [('main', 'Workflow'), ('main', 'Activity'), ('main.control', 'Activity')]
                return json.dumps(dict(schemaVersion=1, **route, registrationsSha256='a' * 64,
                                       configurationSha256=digest, pollers=[
                                           dict(taskQueue=q, type=t) for q, t in pairs]) | self.override)
            return json.dumps(route)

        def pid(label, **kwargs):
            if self.delayed and not self.owner.exists():
                return 42
            return json.loads(self.owner.read_text())['pid']

        def wait(seconds):
            if self.delayed:
                self.owner.write_text(json.dumps(self.new_owner))

        with tempfile.TemporaryDirectory(dir=self.home) as scratch, \
                patch.object(Path, 'home', return_value=self.home), \
                patch.object(update, 'job_pid', side_effect=pid), \
                patch.object(update, 'output', side_effect=output), \
                patch.object(update.time, 'sleep', side_effect=wait), \
                patch.object(update.os, 'kill', side_effect=ProcessLookupError), \
                patch.object(update.subprocess, 'run', side_effect=run):
            self.result = update.update(self.args, Path(scratch))
        return commands

    def test_exact_replacement_only(self):
        self.candidate(True)
        self.args.apply = False
        self.switch()
        self.assertIsNone(self.result)
        self.args.apply = True
        self.switch()
        self.assertEqual(self.result['kind'], 'worker-update-observation')
        self.assertEqual(self.result['owner'], self.new_owner)
        self.assertEqual(self.result['archiveSha256'], self.args.sha256)
        self.assertEqual(self.result['lockfileSha256'], hashlib.sha256(b'locked').hexdigest())
        self.assertEqual(self.result['configuration']['namespace'], 'new')
        self.assertEqual([json.loads(c[3])['namespace'] for c in self.events], ['old','new','new','new'])
        self.switch()
        self.assertIsNone(self.result)

    def test_changed_owner_on_failed_attempt_is_fatal(self):
        self.candidate(True)
        def change(*argv):
            if self.owner.exists() and json.loads(self.owner.read_text())['pid'] == 2:
                self.owner.write_text(json.dumps(dict(self.new_owner, id='12345679-1234-4234-8234-123456789abc')))
                raise update.subprocess.CalledProcessError(1, argv)
        self.hook = change
        with self.assertRaisesRegex(ValueError, 'owner'):
            self.switch()

    def test_changes_during_observation_stop_the_switch(self):
        for name, path in [('package', self.worker), ('configuration', self.host / 'worker.json'),
                           ('lock', self.args.lockfile), ('owner', self.owner),
                           ('plist', next(self.home.rglob('*.plist'))), ('receipt', self.args.receipt)]:
            with self.subTest(name=name):
                def replace(*argv):
                    original = path.read_bytes()
                    path.write_bytes(original + b' ')
                    path.write_bytes(original)
                self.hook = replace
                with self.assertRaisesRegex(ValueError, 'changed'):
                    self.switch()
                self.assertEqual(self.worker.read_text(), 'old')
                self.assertTrue(self.owner.exists())

    def test_missing_identity_module_never_uses_legacy(self):
        self.worker.write_text('--check-pollers')
        with self.assertRaisesRegex(ValueError, 'identity module'):
            self.switch()
        self.assertFalse(self.events)

    def test_downgrade_checks_modern_source_then_legacy_without_observation(self):
        self.candidate(True)
        self.switch()
        self.events.clear()
        self.candidate()
        self.new_owner = dict(pid=3)
        self.switch()
        self.assertEqual(self.events[0][-1], self.package)
        self.assertEqual(json.loads(self.events[-1][-1]), dict(pid=3, id=None))
        self.assertIsNone(self.result)

    def test_pre_observer_source_uses_candidate_observer(self):
        modules = self.package / 'dist/worker'
        modules.mkdir(parents=True)
        (modules / 'hostIdentity.js').write_text('old')
        self.owner.write_text(json.dumps(dict(pid=1, id='12345679-1234-4234-8234-123456789abc')))
        self.candidate(True)
        self.switch()
        self.assertNotEqual(self.events[0][-1], self.package)
        self.assertEqual(self.events[-1][-1], self.package)

    def test_successful_poll_does_not_hide_package_change(self):
        self.candidate(True)
        def change(*argv):
            if argv[-1] == self.package:
                self.worker.write_text('different')
        self.hook = change
        with self.assertRaisesRegex(ValueError, 'package changed'):
            self.switch()

    def test_successful_poll_does_not_hide_retained_state_change(self):
        self.candidate(True)
        self.state['state']['kept'] = 'before'
        def change(*argv):
            if argv[-1] == self.package:
                self.state['state']['kept'] = 'after'
        self.hook = change
        with self.assertRaisesRegex(ValueError, 'Retained state changed'):
            self.switch()

    def test_retry_accepts_only_same_owner(self):
        self.candidate(True)
        attempts = []
        def retry(*argv):
            if argv[-1] == self.package:
                attempts.append(argv)
                if len(attempts) == 1:
                    raise update.subprocess.CalledProcessError(1, argv)
        self.hook = retry
        self.switch()
        self.assertEqual(len(attempts), 2)
        self.assertEqual(self.result['owner'], self.new_owner)

    def test_candidate_namespace_busy_before_stop(self):
        self.candidate(True)
        def busy(*argv):
            if json.loads(argv[3])['namespace'] == 'new':
                raise update.subprocess.CalledProcessError(1, argv)
        self.hook = busy
        with self.assertRaises(update.subprocess.CalledProcessError):
            self.switch()
        self.assertTrue(self.owner.exists())
        self.assertEqual(self.worker.read_text(), 'old')

    def test_owner_uuid_reuse_fails_after_bootstrap(self):
        self.candidate(True)
        self.owner.write_text(json.dumps(dict(pid=1, id=self.new_owner['id'])))
        with self.assertRaisesRegex(ValueError, 'owner reused'):
            self.switch()

    def test_disappearing_owner_during_retry_is_fatal(self):
        self.candidate(True)
        def remove(*argv):
            if argv[-1] == self.package:
                self.owner.unlink()
                raise update.subprocess.CalledProcessError(1, argv)
        self.hook = remove
        with self.assertRaises(FileNotFoundError):
            self.switch()

    def test_launchagent_restart_before_owner_appears_is_fatal(self):
        self.candidate(True)
        self.delayed = True
        with self.assertRaisesRegex(ValueError, 'LaunchAgent PID changed'):
            self.switch()

    def test_changed_expected_configuration_never_falls_back(self):
        self.candidate(True)
        self.override = {}
        def change(*argv):
            if argv[-1] == self.package:
                self.override['configurationSha256'] = 'c' * 64
        self.hook = change
        with self.assertRaisesRegex(ValueError, 'Expected pollers changed'):
            self.switch()

    def test_invalid_expected_configuration_blocks_stop(self):
        self.candidate(True)
        for override in [dict(schemaVersion=True), dict(pollers=[]), dict(namespace='wrong'),
                         dict(configurationSha256='bad'), dict(configurationSha256='f' * 64)]:
            with self.subTest(override=override):
                self.override = override
                with self.assertRaisesRegex(ValueError, 'Invalid poller'):
                    self.switch()
                self.assertEqual(self.worker.read_text(), 'old')
                self.assertFalse(self.events)

    def test_record_output_requires_complete_write(self):
        record = dict(kind='worker-update-observation', schemaVersion=1, identity='тест')
        stream = io.BytesIO()
        with patch.object(update.sys, 'stdout', SimpleNamespace(buffer=stream)):
            update.emit(record)
        self.assertEqual(stream.getvalue(), (
            '{"kind":"worker-update-observation","schemaVersion":1,"identity":"тест"}\n').encode())
        partial = SimpleNamespace(write=lambda data: len(data)-1)
        with patch.object(update.sys, 'stdout', SimpleNamespace(buffer=partial)), \
                self.assertRaisesRegex(ValueError, 'Incomplete'):
            update.emit(record)

    def test_switch_and_repeat(self):
        commands = self.switch()
        self.assertIsNone(self.result)
        self.assertTrue(any('bootstrap' in c for c in commands))
        self.assertEqual(self.worker.read_text(), 'updated')
        self.assertFalse(any('bootout' in c for c in self.switch()))

    def test_apply_requires_target_run_inputs_before_opening_host(self):
        arguments = ['update.py', 'candidate.tgz', '0' * 64, '--apply']
        for options in [[], ['--receipt', 'result.json'], ['--artifacts', 'artifacts']]:
            with self.subTest(options=options), \
                    patch.object(update.sys, 'argv', arguments + options), \
                    patch.object(update.os, 'open') as open_host, \
                    contextlib.redirect_stderr(io.StringIO()) as error, \
                    self.assertRaises(SystemExit) as exit_result:
                update.main()
            self.assertEqual(exit_result.exception.code, 2)
            self.assertIn('--apply requires --receipt and --artifacts', error.getvalue())
            open_host.assert_not_called()

    def test_preflight_refusals_leave_worker_and_package_intact(self):
        with self.assertRaisesRegex(RuntimeError, 'active workflow'):
            self.switch(busy=True)
        self.args.sha256 = '0' * 64
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            self.switch()
        self.assertEqual(self.worker.read_text(), 'old')
        self.assertEqual(self.owner.read_text(), '{"pid":1}')


if __name__ == '__main__':
    unittest.main()

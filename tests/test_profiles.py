import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


loader = importlib.machinery.SourceFileLoader('yotsu', str(Path(__file__).resolve().parents[1] / 'scripts/yotsu'))
spec = importlib.util.spec_from_loader(loader.name, loader)
yotsu = importlib.util.module_from_spec(spec)
loader.exec_module(yotsu)


class ProfilesTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.default_home = Path(self.temp.name) / 'default-home'
        self.default_home.mkdir()
        home_patch = patch.object(yotsu.Path, 'home', return_value=self.default_home)
        home_patch.start()
        self.addCleanup(home_patch.stop)
        self.manager = yotsu.Manager(Path(self.temp.name) / 'profiles')
        for name in ('personal', 'work'):
            home = self.manager.home(name)
            home.mkdir(parents=True)
            token = home / yotsu.TOKEN
            token.parent.mkdir(parents=True)
            token.write_text('test credential')
        yotsu.atomic_json(self.manager.state_path, {
            'active': 'personal', 'accounts': {'personal': {}, 'work': {}}})

    def test_new_profiles_share_settings_and_edits(self):
        shared = self.default_home / '.gemini/antigravity-cli/settings.json'
        yotsu.atomic_json(shared, {'model': 'chosen', 'permissions': {'allow': ['command(ls)']}})
        for name in ('personal', 'work'):
            self.manager.prepare(self.manager.home(name))
            settings = self.manager.home(name) / '.gemini/antigravity-cli/settings.json'
            self.assertTrue(settings.is_symlink())
            self.assertTrue(settings.samefile(shared))
        settings.write_text(json.dumps({'model': 'updated'}))
        self.assertEqual(json.loads(shared.read_text()), {'model': 'updated'})

    def test_prepare_preserves_private_settings_and_repairs_replaced_link(self):
        home = self.manager.home('personal')
        settings = home / '.gemini/antigravity-cli/settings.json'
        yotsu.atomic_json(settings, {'model': 'private'})
        self.manager.prepare(home)
        backups = list(settings.parent.glob('settings.json.backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(json.loads(backups[0].read_text()), {'model': 'private'})
        self.manager.prepare(home)
        self.assertEqual(len(list(settings.parent.glob('settings.json.backup-*'))), 1)
        yotsu.atomic_json(settings, {'model': 'replaced-link'})
        self.manager.prepare(home)
        self.assertTrue(settings.is_symlink())
        self.assertEqual(len(list(settings.parent.glob('settings.json.backup-*'))), 2)

    def test_switch_only_changes_default(self):
        self.manager.use('work')
        self.assertEqual(self.manager.selected(), 'work')
        self.assertEqual((self.manager.home('personal') / yotsu.TOKEN).read_text(), 'test credential')
        self.assertEqual(self.manager.state_path.stat().st_mode & 0o777, 0o600)

    def test_cancelled_login_is_not_registered_and_can_be_retried(self):
        with patch.object(yotsu.sys.stdin, 'isatty', return_value=True), \
             patch.object(self.manager, 'binary', return_value='/fake/agy'), \
             patch.object(yotsu.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1)), \
             patch('builtins.print'):
            with self.assertRaisesRegex(ValueError, 'Login did not finish'):
                self.manager.add('new')
        self.assertNotIn('new', self.manager.state()['accounts'])
        settings = self.manager.home('new') / '.gemini/antigravity-cli/settings.json'
        yotsu.atomic_json(settings, {'custom': True})

        def login(*args, **kwargs):
            (self.manager.home('new') / yotsu.TOKEN).write_text('new credential')
            return subprocess.CompletedProcess([], 0)

        with patch.object(yotsu.sys.stdin, 'isatty', return_value=True), \
             patch.object(self.manager, 'binary', return_value='/fake/agy'), \
             patch.object(yotsu.subprocess, 'run', side_effect=login), patch('builtins.print'):
            self.manager.add('new')
        self.assertIn('new', self.manager.state()['accounts'])
        self.assertTrue(settings.is_symlink())
        backups = list(settings.parent.glob('settings.json.backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertTrue(json.loads(backups[0].read_text())['custom'])

    def test_invalid_names_cannot_escape_root(self):
        for name in ('../work', '/tmp/work', '.', 'work/name', 'work\n'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.manager.home(name)

    def test_launch_preserves_cwd_arguments_and_isolates_identity(self):
        fake = Path(self.temp.name) / 'fake-agy'
        fake.write_text('#!/usr/bin/env python3\nimport json, os, sys\n'
                        'from pathlib import Path\n'
                        'Path(os.environ["YOTSUBURN_AGY_CACHE"]).write_text(json.dumps({'
                        '"cwd":os.getcwd(),"argv":sys.argv[1:],"env":dict(os.environ)}))\n')
        fake.chmod(0o700)
        with patch.dict(os.environ, {'YOTSUBURN_AGY_BINARY': str(fake), 'AGY_ADC_AUTH': '1',
                                     'JETSKI_OAUTH_TOKEN': 'wrong-account'}):
            code = self.manager.run('work', ['--model', 'example', '-p', 'literal $(text)'])
        self.assertEqual(code, 0)
        settings = self.manager.home('work') / '.gemini/antigravity-cli/settings.json'
        self.assertTrue(settings.is_symlink())
        report = json.loads((self.manager.home('work') / 'quota.json').read_text())
        self.assertEqual(report['cwd'], os.getcwd())
        self.assertEqual(report['argv'], ['--model', 'example', '-p', 'literal $(text)'])
        self.assertEqual(report['env']['HOME'], str(self.manager.home('work')))
        self.assertEqual(report['env']['DBUS_SESSION_BUS_ADDRESS'], 'unix:path=/dev/null')
        self.assertNotIn('AGY_ADC_AUTH', report['env'])
        self.assertNotIn('JETSKI_OAUTH_TOKEN', report['env'])

    def test_busy_profile_cannot_run_or_be_removed(self):
        with self.manager.locked(self.manager.home('work') / 'session.lock'):
            with self.assertRaisesRegex(ValueError, 'busy'):
                self.manager.run('work', [])
            with self.assertRaisesRegex(ValueError, 'busy'):
                self.manager.remove('work')
        self.assertIn('work', self.manager.state()['accounts'])

    def test_multiple_sessions_can_run_same_profile_while_blocking_remove_and_rename(self):
        fake = Path(self.temp.name) / 'fake-agy'
        fake.write_text('#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n')
        fake.chmod(0o700)
        with self.manager.locked(self.manager.home('work') / 'session.lock', blocking=False, shared=True):
            with patch.dict(os.environ, {'YOTSUBURN_AGY_BINARY': str(fake)}):
                self.assertEqual(self.manager.run('work', []), 0)
            with self.assertRaisesRegex(ValueError, 'busy'):
                self.manager.remove('work')
            with self.assertRaisesRegex(ValueError, 'busy'):
                self.manager.rename('work', 'work2')
        self.assertIn('work', self.manager.state()['accounts'])

    def test_refresh_failure_preserves_cache(self):
        cache = self.manager.home('personal') / 'quota.json'
        yotsu.atomic_json(cache, {'quota': {'old': {}}, 'updated_at': 123})
        with patch.object(self.manager, 'binary', return_value='/fake/agy'), \
             patch.object(yotsu.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, 'invalid', '')):
            with self.assertRaisesRegex(ValueError, 'previous report'):
                self.manager.refresh('personal')
        self.assertEqual(json.loads(cache.read_text())['updated_at'], 123)
        self.assertTrue(self.manager.state()['accounts']['personal']['error'])

    def test_quota_parse_preserves_distinct_weekly_only_pool(self):
        report = yotsu.quota_report('Gemini Models\t5h\t72%\t2026-12-06T00:00:00Z\n'
                                    'Gemini 4 Argon\tWeekly\t18.5%\t2026-12-10T00:00:00+00:00')
        self.assertEqual(report['quota']['Gemini Models 5h']['remaining_fraction'], .72)
        self.assertEqual(report['quota']['Gemini 4 Argon weekly']['remaining_fraction'], .185)
        self.assertEqual(len(report['quota']), 2)

    def test_removal_retains_credential_and_selects_remaining_account(self):
        with patch('builtins.print'):
            self.manager.remove('personal')
        self.assertEqual(self.manager.selected(), 'work')
        self.assertFalse(self.manager.home('personal').exists())
        recovered = list((self.manager.root / 'removed').iterdir())
        self.assertEqual(len(recovered), 1)
        self.assertTrue((recovered[0] / yotsu.TOKEN).is_file())

    def test_removal_restores_profile_if_state_write_fails(self):
        with patch.object(yotsu, 'atomic_json', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.manager.remove('work')
        self.assertIn('work', self.manager.state()['accounts'])
        self.assertTrue((self.manager.home('work') / yotsu.TOKEN).is_file())

    def test_terminal_launch_does_not_keep_popup_pipes_open(self):
        argv = ['yotsu', '--root', str(self.manager.root), 'agy', 'terminal', 'run', 'work']
        with patch.object(yotsu.sys, 'argv', argv), \
             patch.object(yotsu, 'terminal_command', return_value=['/fake/terminal']), \
             patch.object(yotsu, 'choose_directory', return_value=Path(self.temp.name)), \
             patch.object(yotsu.subprocess, 'Popen') as launch:
            self.assertEqual(yotsu.main(), 0)
        for stream in ('stdin', 'stdout', 'stderr'):
            self.assertEqual(launch.call_args.kwargs[stream], subprocess.DEVNULL)

    def test_folder_choice_is_remembered_and_cancel_keeps_it(self):
        chosen = Path(self.temp.name) / 'project'
        chosen.mkdir()
        picked = subprocess.CompletedProcess([], 0, f'{chosen}\n', '')
        cancelled = subprocess.CompletedProcess([], 1, '', '')
        with patch.object(yotsu.shutil, 'which', return_value='/usr/bin/zenity'), \
             patch.object(yotsu.subprocess, 'run', side_effect=[picked, cancelled]) as dialog:
            self.assertEqual(yotsu.choose_directory(self.manager, 'work'), chosen)
            self.assertIsNone(yotsu.choose_directory(self.manager, 'work'))
        self.assertIn(f'--filename={chosen}/', dialog.call_args.args[0])

    def test_cancelled_folder_choice_opens_no_terminal(self):
        argv = ['yotsu', '--root', str(self.manager.root), 'agy', 'terminal', 'run', 'work']
        with patch.object(yotsu.sys, 'argv', argv), \
             patch.object(yotsu, 'choose_directory', return_value=None), \
             patch.object(yotsu.subprocess, 'Popen') as launch:
            self.assertEqual(yotsu.main(), 0)
        launch.assert_not_called()

    def source_home(self):
        home = Path(self.temp.name) / 'source'
        token = home / yotsu.TOKEN
        token.parent.mkdir(parents=True)
        token.write_text(json.dumps({'token': {'access_token': 'test-access', 'refresh_token': 'test-refresh'}}))
        return home

    def test_import_copies_file_credential_and_settings_without_changing_source(self):
        source = self.source_home()
        settings = source / '.gemini/antigravity-cli/settings.json'
        settings.write_text(json.dumps({'model': 'example', 'statusLine': {'command': 'original'}}))
        before = (source / yotsu.TOKEN).read_bytes(), settings.read_bytes()
        with patch.object(yotsu.Path, 'home', return_value=source), \
             patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': ''}), patch('builtins.print'):
            self.manager.import_current('existing')
        home = self.manager.home('existing')
        self.assertEqual(json.loads((home / yotsu.TOKEN).read_text()), json.loads(before[0]))
        self.assertEqual((home / yotsu.TOKEN).stat().st_mode & 0o777, 0o600)
        copied_settings = json.loads((home / '.gemini/antigravity-cli/settings.json').read_text())
        self.assertEqual(copied_settings['model'], 'example')
        self.assertEqual(copied_settings['statusLine']['command'], 'original')
        self.assertTrue((home / '.gemini/antigravity-cli/settings.json').is_symlink())
        self.assertTrue((home / '.gemini/antigravity-cli/settings.json').samefile(settings))
        self.assertEqual(((source / yotsu.TOKEN).read_bytes(), settings.read_bytes()), before)
        self.assertEqual(self.manager.state()['accounts']['existing']['imported_from'], 'file')
        self.assertEqual(self.manager.selected(), 'personal')

    def test_import_prefers_keyring_over_stale_file(self):
        source = self.source_home()
        credential = {'token': {'access_token': 'keyring-access'}}
        with patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': 'test'}), \
             patch.object(yotsu.subprocess, 'run', return_value=subprocess.CompletedProcess(
                 [], 0, json.dumps(credential).encode(), b'')):
            value, backend = yotsu.current_credential(source)
        self.assertEqual(value, credential)
        self.assertEqual(backend, 'keyring')

    def test_missing_keyring_item_falls_back_to_file(self):
        source = self.source_home()
        with patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': 'test'}), \
             patch.object(yotsu.subprocess, 'run', return_value=subprocess.CompletedProcess([], 3, b'', b'')):
            value, backend = yotsu.current_credential(source)
        self.assertEqual(backend, 'file')
        self.assertEqual(value['token']['access_token'], 'test-access')

    def test_locked_keyring_does_not_silently_import_stale_file(self):
        source = self.source_home()
        with patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': 'test'}), \
             patch.object(yotsu.subprocess, 'run', return_value=subprocess.CompletedProcess(
                 [], 1, b'', b'sensitive diagnostic')):
            with self.assertRaisesRegex(ValueError, 'Cannot read the desktop keyring') as caught:
                yotsu.current_credential(source)
        self.assertNotIn('sensitive', str(caught.exception))

    def test_invalid_credentials_do_not_leak_payload(self):
        for payload in (b'private-secret-not-json', b'[]', b'{"token": {"access_token": ""}}'):
            with self.subTest(payload=payload), self.assertRaises(ValueError) as caught:
                yotsu.validate_credential(payload)
            self.assertNotIn('private-secret', str(caught.exception))

    def test_import_never_overwrites_existing_profile(self):
        with patch.object(yotsu, 'current_credential') as credential:
            with self.assertRaisesRegex(ValueError, 'already exists'):
                self.manager.import_current('personal')
        credential.assert_not_called()

    def test_first_import_becomes_default(self):
        source = self.source_home()
        manager = yotsu.Manager(Path(self.temp.name) / 'empty-manager')
        with patch.object(yotsu.Path, 'home', return_value=source), \
             patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': ''}), patch('builtins.print'):
            manager.import_current('existing')
        self.assertEqual(manager.selected(), 'existing')

    def test_missing_login_does_not_create_a_profile(self):
        source = Path(self.temp.name) / 'no-login'
        with patch.object(yotsu.Path, 'home', return_value=source), \
             patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': ''}):
            with self.assertRaisesRegex(ValueError, 'No existing Antigravity login'):
                self.manager.import_current('existing')
        self.assertFalse(self.manager.home('existing').exists())
        self.assertNotIn('existing', self.manager.state()['accounts'])

    def test_failed_import_state_write_cleans_up_staged_credential(self):
        source = self.source_home()
        real_write = yotsu.atomic_json

        def write(path, value):
            if path == self.manager.state_path:
                raise OSError('disk full')
            real_write(path, value)

        with patch.object(yotsu.Path, 'home', return_value=source), \
             patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': ''}), \
             patch.object(yotsu, 'atomic_json', side_effect=write):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.manager.import_current('existing')
        self.assertFalse(self.manager.home('existing').exists())
        self.assertNotIn('existing', self.manager.state()['accounts'])
        self.assertFalse(list((self.manager.root / 'profiles').glob('.import-*')))

    def test_import_seeds_email_and_quota_from_source_cache(self):
        source = self.source_home()
        cache = source / '.cache/antigravity-quota.json'
        cache.parent.mkdir(parents=True)
        cache.write_text(json.dumps({
            'quota': {'gemini-weekly': {'remaining_fraction': 0.6}},
            'plan_tier': 'Antigravity Starter Quota',
            'email': 'User@Example.com',
            'updated_at': 1000,
        }))
        with patch.object(yotsu.Path, 'home', return_value=source), \
             patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': ''}), patch('builtins.print'):
            self.manager.import_current('existing')
        meta = self.manager.state()['accounts']['existing']
        self.assertEqual(meta['email'], 'user@example.com')
        seeded = json.loads((self.manager.home('existing') / 'quota.json').read_text())
        self.assertEqual(seeded['plan_tier'], 'Antigravity Starter Quota')

    def test_refresh_preserves_existing_email_and_plan_tier(self):
        cache = self.manager.home('personal') / 'quota.json'
        yotsu.atomic_json(cache, {
            'quota': {'gemini-weekly': {'remaining_fraction': 0.5}},
            'email': 'user@example.com',
            'plan_tier': 'Antigravity Starter Quota',
            'updated_at': 100,
        })
        usage = 'Gemini Models\tWeekly\t70%\t2026-12-10T12:00:00Z\n'
        with patch.object(self.manager, 'binary', return_value='/fake/agy'), \
             patch.object(yotsu.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, usage, '')):
            self.manager.refresh('personal')
        updated = json.loads(cache.read_text())
        self.assertEqual(updated['email'], 'user@example.com')
        self.assertEqual(updated['plan_tier'], 'Antigravity Starter Quota')
        self.assertEqual(updated['quota']['Gemini Models weekly']['remaining_fraction'], 0.7)

    def test_terminal_command_prefers_active_ddterm_and_falls_back(self):
        with patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/tmp/bus'}), \
             patch.object(yotsu.shutil, 'which', side_effect=lambda name: '/usr/bin/' + name if name in ('com.github.amezin.ddterm', 'xdg-terminal-exec') else None), \
             patch.object(yotsu.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '(true,)\n', '')):
            cmd = yotsu.terminal_command(['agy', 'run', 'work'], title='agy: work')
        self.assertEqual(cmd[:5], ['/usr/bin/com.github.amezin.ddterm', '--tab', '--title', 'agy: work', '--'])

        self.assertEqual(yotsu.terminal_title('run', ['work'], self.manager), 'agy: work')
        self.assertEqual(yotsu.terminal_title('run', [], self.manager), 'agy: personal')
        self.assertEqual(yotsu.terminal_title('add', [], self.manager), 'agy: add')
        self.assertEqual(yotsu.terminal_title('remove', ['work'], self.manager), 'agy: remove work')

        with patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/tmp/bus'}), \
             patch.object(yotsu.shutil, 'which', side_effect=lambda name: '/usr/bin/xdg-terminal-exec' if name == 'xdg-terminal-exec' else None), \
             patch.object(yotsu.Path, 'is_file', return_value=False):
            cmd = yotsu.terminal_command(['agy', 'run', 'work'], title='agy: work')
        self.assertEqual(cmd[0], '/usr/bin/xdg-terminal-exec')

    def test_rename_moves_profile_and_updates_active(self):
        self.manager.rename('personal', 'main')
        self.assertEqual(self.manager.selected(), 'main')
        self.assertFalse(self.manager.home('personal').exists())
        self.assertTrue((self.manager.home('main') / yotsu.TOKEN).is_file())
        self.assertNotIn('personal', self.manager.state()['accounts'])
        self.assertIn('main', self.manager.state()['accounts'])

    def test_rename_rejects_existing_target_and_busy_profile(self):
        with self.assertRaisesRegex(ValueError, 'already exists'):
            self.manager.rename('personal', 'work')
        with self.manager.locked(self.manager.home('personal') / 'session.lock'):
            with self.assertRaisesRegex(ValueError, 'busy'):
                self.manager.rename('personal', 'main')
        self.assertIn('personal', self.manager.state()['accounts'])

    def test_rename_restores_directory_if_state_write_fails(self):
        with patch.object(yotsu, 'atomic_json', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.manager.rename('personal', 'main')
        self.assertIn('personal', self.manager.state()['accounts'])
        self.assertTrue((self.manager.home('personal') / yotsu.TOKEN).is_file())

    def test_prepare_links_dev_configs_without_overwriting_profile_files(self):
        (self.default_home / '.gitconfig').write_text('[user]\n\tname = Test\n')
        (self.default_home / '.ssh').mkdir()
        (self.default_home / '.config/gh').mkdir(parents=True)
        (self.default_home / '.config/gh/hosts.yml').write_text('github.com:\n')

        personal = self.manager.home('personal')
        (personal / '.gitconfig').write_text('[user]\n\tname = Custom\n')

        self.manager.prepare(personal)
        self.assertFalse((personal / '.gitconfig').is_symlink())
        self.assertIn('Custom', (personal / '.gitconfig').read_text())
        self.assertTrue((personal / '.ssh').is_symlink())
        self.assertTrue((personal / '.ssh').samefile(self.default_home / '.ssh'))
        self.assertTrue((personal / '.config/gh').is_symlink())
        self.assertTrue((personal / '.config/gh').samefile(self.default_home / '.config/gh'))

        work = self.manager.home('work')
        self.manager.prepare(work)
        self.assertTrue((work / '.gitconfig').is_symlink())
        self.assertTrue((work / '.gitconfig').samefile(self.default_home / '.gitconfig'))


class OtherProviderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def add(self, manager, name):
        def login(command, env, cwd):
            (Path(cwd) / manager.credential).write_text('{}')
            return subprocess.CompletedProcess(command, 0)
        with patch.object(yotsu.sys.stdin, 'isatty', return_value=True), \
             patch.object(manager, 'binary', return_value='/fake/cli'), \
             patch.object(yotsu.subprocess, 'run', side_effect=login), patch('builtins.print'):
            manager.add(name)

    def test_claude_profile_uses_own_config_dir_and_statusline(self):
        manager = yotsu.ClaudeManager(Path(self.temp.name) / 'claude')
        self.add(manager, 'work')
        home = manager.home('work')
        self.assertEqual(manager.state()['active'], 'work')
        settings = json.loads((home / 'settings.json').read_text())
        self.assertIn('claude-statusline.sh', settings['statusLine']['command'])
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'secret'}):
            env = manager.environment('work')
        self.assertEqual(env['CLAUDE_CONFIG_DIR'], str(home))
        self.assertEqual(env['YOTSUBURN_CLAUDE_CACHE'], str(home / 'quota.json'))
        self.assertNotIn('ANTHROPIC_API_KEY', env)

    def test_codex_profile_uses_own_home_and_file_credentials(self):
        manager = yotsu.CodexManager(Path(self.temp.name) / 'codex')
        self.add(manager, 'work')
        home = manager.home('work')
        self.assertIn('"file"', (home / 'config.toml').read_text())
        self.assertEqual(manager.environment('work')['CODEX_HOME'], str(home))

    def test_claude_and_codex_refuse_import_and_refresh(self):
        for cls in (yotsu.ClaudeManager, yotsu.CodexManager):
            manager = cls(Path(self.temp.name) / cls.cli)
            with self.assertRaises(ValueError):
                manager.import_current('x')
            with self.assertRaises(ValueError):
                manager.refresh()


if __name__ == '__main__':
    unittest.main()

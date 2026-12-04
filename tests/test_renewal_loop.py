"""Renewals PR 3, collector side: cards go to Telegram once, answered cards are acknowledged, every non-Keep decision
opens an agent task or, for a Move with mapped pools, disables them in Launch (only after the paid period ends).
No network: Zecori and Telegram are fakes; Launch is a stand-in with its CLI contract against a temporary state file."""
import importlib.machinery, importlib.util, json, os, stat, subprocess, sys, tempfile, unittest
from pathlib import Path


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace('-', '_'), str(Path(__file__).parents[1] / 'collector' / name))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec); loader.exec_module(module); return module


loop = load('ai-renewal-loop')
CARD = {'kind': 'card', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'anchor': '2026-12-07@v1', 'nonce': 'nonce-nonce-nonce-1', 'daysLeft': 5, 'title': 'Fixture AI renews in 5 days',
        'lines': ['Pro · $200.00 per month'], 'buttons': [{'choice': c, 'url': f'https://zecori.example/r/{c}'} for c in ('keep', 'downgrade', 'cancel', 'move')]}


class FakeZecori:
    def __init__(self, plan, refuse=()):
        self.answer, self.events, self.refuse, self.dry = plan, [], set(refuse), None

    def plan(self, dry_run=False):
        self.dry = dry_run; return self.answer

    def event(self, kind, subscription_id, period, detail):
        if kind in self.refuse:
            return {'recorded': False}
        self.events.append((kind, subscription_id, period, detail)); return {'recorded': True}


class FakeTelegram:
    def __init__(self, fail=False):
        self.sent, self.edited, self.fail = [], [], fail

    def send(self, text, buttons):
        if self.fail:
            raise loop.TelegramRefused('down')
        self.sent.append((text, buttons)); return {'chat_id': '1', 'message_id': len(self.sent)}

    def acknowledge(self, ref, text):
        self.edited.append((ref, text))


class RenewalLoopTests(unittest.TestCase):
    def test_sends_cards_with_url_buttons_and_reports_them(self):
        zecori, telegram = FakeZecori({'cards': [CARD]}), FakeTelegram()
        self.assertEqual(loop.run_pass(zecori, telegram, '')['cards'], 1)
        self.assertEqual([b['choice'] for b in telegram.sent[0][1]], ['keep', 'downgrade', 'cancel', 'move'])
        # Reserved before sending, confirmed after: a lost confirmation makes the next pass resend the same card.
        self.assertEqual(zecori.events, [('card_sent', 'pro-a', '2026-12-07', {'nonce': 'nonce-nonce-nonce-1', 'anchor': '2026-12-07@v1'}), ('card_delivered', 'pro-a', '2026-12-07', {'chat_id': '1', 'message_id': 1, 'anchor': '2026-12-07@v1'})])

    def test_a_lost_reservation_race_sends_nothing(self):
        raced, telegram = FakeZecori({'cards': [CARD]}, refuse={'card_sent'}), FakeTelegram()
        loop.run_pass(raced, telegram, '')
        self.assertEqual((telegram.sent, raced.events), ([], []))

    def test_a_failed_send_is_not_reported(self):
        zecori = FakeZecori({'cards': [CARD]})
        loop.run_pass(zecori, FakeTelegram(fail=True), '', log=lambda *a, **k: None)
        self.assertEqual([e[0] for e in zecori.events], ['card_sent'])

    def test_keyboard_is_two_by_two_url_buttons(self):
        calls = []
        telegram = loop.Telegram('TOKEN', '42', request=lambda url, body=None, token=None: (calls.append((url, body)), {'ok': True, 'result': {'message_id': 9}})[1])
        self.assertEqual(telegram.send('text', CARD['buttons']), {'chat_id': '42', 'message_id': 9})
        url, body = calls[0]
        self.assertTrue(url.endswith('/sendMessage'))
        self.assertEqual([[b['text'] for b in row] for row in body['reply_markup']['inline_keyboard']], [['Keep', 'Downgrade'], ['Cancel', 'Move']])
        self.assertTrue(all('url' in b and 'callback_data' not in b for row in body['reply_markup']['inline_keyboard'] for b in row))

    def test_acknowledges_answered_cards(self):
        acks = [{'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'keep', 'source': 'default', 'decisionId': 'd-1', 'message': {'chat_id': '1', 'message_id': m}} for m in (3, 4)]
        zecori, telegram = FakeZecori({'acknowledgements': acks}), FakeTelegram()
        loop.run_pass(zecori, telegram, '')
        self.assertEqual([ref['message_id'] for ref, _ in telegram.edited], [3, 4])
        self.assertIn('Keep by default', telegram.edited[0][1])
        self.assertEqual([(e[0], e[3]['decisionId'], e[3]['message_id']) for e in zecori.events], [('acknowledged', 'd-1', 3), ('acknowledged', 'd-1', 4)])

    def test_decisions_open_agent_tasks_and_move_waits_for_the_period_end(self):
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            actions = [
                {'decisionId': 'd-cancel', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'choice': 'cancel', 'periodEnded': False},
                {'decisionId': 'd-move-early', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'periodEnded': False},
                {'decisionId': 'd-move', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'periodEnded': True},
            ]
            zecori = FakeZecori({'actions': actions})
            loop.run_pass(zecori, FakeTelegram(), f'cat >> {tasks}; echo >> {tasks}')
            self.assertEqual([json.loads(line)['decisionId'] for line in tasks.read_text().splitlines()], ['d-cancel', 'd-move'])
            self.assertEqual([(e[0], e[3]['decisionId'], e[3]['state'], e[3].get('result')) for e in zecori.events],
                             [('execution', 'd-cancel', 'started', None), ('execution', 'd-cancel', 'task_created', None),
                              ('execution', 'd-move', 'started', None), ('execution', 'd-move', 'task_created', None)])

    def test_no_task_command_does_nothing(self):
        action = {'decisionId': 'd', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'periodEnded': True}
        self.assertIsNone(loop.execute(action, ''))

    def test_dry_run_changes_nothing(self):
        zecori, telegram = FakeZecori({'cards': [CARD], 'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'cancel', 'periodEnded': False}]}), FakeTelegram()
        loop.run_pass(zecori, telegram, 'false', dry_run=True, log=lambda *a, **k: None)
        self.assertEqual((telegram.sent, zecori.events, zecori.dry), ([], [], True))

    def test_a_started_execution_is_resumed_without_a_second_start(self):
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            zecori = FakeZecori({'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'choice': 'cancel', 'periodEnded': False, 'started': True}]})
            loop.run_pass(zecori, FakeTelegram(), f'cat >> {tasks}')
            # A resumed execution still asks Zecori first (the start check runs on every attempt).
            self.assertEqual([(e[3]['state']) for e in zecori.events], ['started', 'task_created'])
            self.assertEqual(json.loads(tasks.read_text())['decisionId'], 'd')

    def test_telegram_errors_are_read_from_the_http_body(self):
        import io, urllib.error
        def failing(url, body, opener=None):
            raise urllib.error.HTTPError(url, 400, 'Bad Request', {}, io.BytesIO(b'{"ok":false,"error_code":400,"description":"Bad Request: message is not modified"}'))
        original = loop.http_json
        loop.http_json = lambda url, body=None, token=None, opener=None: failing(url, body)
        try:
            loop.Telegram('TOKEN', '1').acknowledge({'chat_id': '1', 'message_id': 2}, 'text')
            loop.http_json = lambda url, body=None, token=None, opener=None: (_ for _ in ()).throw(urllib.error.HTTPError(url, 429, 'Too Many', {}, io.BytesIO(b'{"ok":false,"error_code":429,"parameters":{"retry_after":5}}')))
            with self.assertRaises(loop.RateLimited):
                loop.Telegram('TOKEN', '1').send('text', CARD['buttons'])
        finally:
            loop.http_json = original


class ReviewRoundTwoTests(unittest.TestCase):
    def test_a_lost_delivery_report_is_replayed_before_the_next_plan_so_nothing_is_resent(self):
        class Flaky(FakeZecori):
            def __init__(self, plan):
                super().__init__(plan); self.down = True
            def event(self, kind, *args):
                if kind == 'card_delivered' and self.down:
                    raise RuntimeError('timeout')
                return super().event(kind, *args)
        with tempfile.TemporaryDirectory() as directory:
            spool = loop.Spool(str(Path(directory) / 'spool.json'))
            zecori, telegram = Flaky({'cards': [CARD]}), FakeTelegram()
            loop.run_pass(zecori, telegram, '', spool=spool)
            self.assertEqual(len(spool.load()), 1)
            zecori.down = False; zecori.answer = {'cards': []}
            loop.run_pass(zecori, telegram, '', spool=spool)
            self.assertEqual(spool.load(), [])
            self.assertEqual([e[0] for e in zecori.events], ['card_sent', 'card_delivered'])
            self.assertEqual(len(telegram.sent), 1)

    def test_a_refused_start_runs_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            zecori = FakeZecori({'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'choice': 'cancel', 'periodEnded': False}]}, refuse={'execution'})
            loop.run_pass(zecori, FakeTelegram(), f'cat >> {tasks}')
            self.assertFalse(tasks.exists())

    def test_a_409_from_zecori_is_a_refusal(self):
        import io, urllib.error
        def conflict(url, body=None, token=None):
            raise urllib.error.HTTPError(url, 409, 'Conflict', {}, io.BytesIO(b'{}'))
        self.assertEqual(loop.Zecori('https://zecori.example', 't', request=conflict).event('execution', 's', '2026-12-05', {}), {'recorded': False, 'allowed': False})


class ReviewRoundThreeTests(unittest.TestCase):
    def test_a_pending_delivery_in_the_spool_blocks_a_resend(self):
        spool = loop.Spool(None)
        spool.save([{'kind': 'card_delivered', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'detail': {'chat_id': '1', 'message_id': 1}}])
        class Down(FakeZecori):
            def event(self, kind, *args):
                if kind == 'card_delivered':
                    raise RuntimeError('down')
                return super().event(kind, *args)
        zecori, telegram = Down({'cards': [{**CARD, 'resend': True}]}), FakeTelegram()
        loop.run_pass(zecori, telegram, '', spool=spool)
        self.assertEqual(telegram.sent, [])

    def test_a_pending_done_in_the_spool_blocks_a_rerun(self):
        spool = loop.Spool(None)
        spool.save([{'kind': 'execution', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'detail': {'decisionId': 'd', 'state': 'done'}}])
        class Down(FakeZecori):
            def event(self, kind, sub, period, detail):
                if detail.get('state') == 'done':
                    raise RuntimeError('down')
                return super().event(kind, sub, period, detail)
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            zecori = Down({'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'choice': 'cancel', 'periodEnded': False, 'started': True}]})
            loop.run_pass(zecori, FakeTelegram(), f'cat >> {tasks}', spool=spool)
            self.assertFalse(tasks.exists())


class ReviewRoundFourTests(unittest.TestCase):
    def test_acknowledgements_name_the_chat(self):
        ack = {'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'keep', 'source': 'link', 'decisionId': 'd', 'message': {'chat_id': '42', 'message_id': 7}}
        zecori = FakeZecori({'acknowledgements': [ack]})
        loop.run_pass(zecori, FakeTelegram(), '')
        self.assertEqual(zecori.events[0][3], {'decisionId': 'd', 'chat_id': '42', 'message_id': 7, 'choice': 'keep'})


class ReviewRoundSevenTests(unittest.TestCase):
    def test_two_passes_offered_one_resend_send_it_once(self):
        """Finding 7: a resend is reserved (attempt n, unique in Zecori) before sending; the pass that loses sends nothing."""
        class Unique(FakeZecori):
            taken = set()
            def event(self, kind, subscription_id, period, detail):
                key = (kind, detail.get('of'), detail.get('nonce'), detail.get('attempt')) if kind == 'resend' else None
                if key in Unique.taken:
                    return {'recorded': False}
                if key:
                    Unique.taken.add(key)
                return super().event(kind, subscription_id, period, detail)
        resend = {**CARD, 'resend': True, 'attempt': 1}
        first, second, telegram = Unique({'cards': [resend]}), Unique({'cards': [resend]}), FakeTelegram()
        loop.run_pass(first, telegram, ''); loop.run_pass(second, telegram, '')
        self.assertEqual(len(telegram.sent), 1)
        self.assertEqual(first.events[0], ('resend', 'pro-a', '2026-12-07', {'nonce': 'nonce-nonce-nonce-1', 'of': 'card', 'attempt': 1, 'anchor': '2026-12-07@v1'}))
        self.assertEqual(second.events, [])

    def test_an_execution_start_names_the_schedule_version_and_the_task_gets_it(self):
        """Finding 4: the start carries the plan's anchor (Zecori refuses a changed schedule), and so does the task."""
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            action = {'decisionId': 'd', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'choice': 'cancel', 'periodEnded': False, 'anchor': '2026-12-05@v2'}
            zecori = FakeZecori({'actions': [action]})
            loop.run_pass(zecori, FakeTelegram(), f'cat >> {tasks}')
            self.assertEqual(zecori.events[0][3], {'decisionId': 'd', 'state': 'started', 'anchor': '2026-12-05@v2'})
            self.assertEqual(json.loads(tasks.read_text())['anchor'], '2026-12-05@v2')


# `launch pools --disable POOL --reason TEXT --hours N` as Launch implements it: a manual disable written to the pools
# state file named by LAUNCH_POOLS_STATE (its `pools.json`).
FAKE_LAUNCH = """import argparse, json, os, sys
parser = argparse.ArgumentParser(); sub = parser.add_subparsers(dest='command'); pools = sub.add_parser('pools')
pools.add_argument('--disable'); pools.add_argument('--enable'); pools.add_argument('--reason'); pools.add_argument('--hours', type=float)
args = parser.parse_args(); path = os.environ['LAUNCH_POOLS_STATE']
state = json.load(open(path)) if os.path.exists(path) else {}
state.setdefault('pools', {})[args.disable] = {'manual': True, 'reason': args.reason, 'hours': args.hours}
json.dump(state, open(path, 'w'))
"""


class ReviewRoundEightTests(unittest.TestCase):
    def test_task_creation_is_its_own_step_not_done(self):
        """Finding 1: the collector reports `task_created`, so the agent's own `started` (and `done`) can follow it."""
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            zecori = FakeZecori({'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'choice': 'cancel', 'periodEnded': False, 'anchor': 'a'}]})
            loop.run_pass(zecori, FakeTelegram(), f'cat >> {tasks}')
            self.assertEqual([e[3]['state'] for e in zecori.events], ['started', 'task_created'])
            self.assertNotIn('done', [e[3]['state'] for e in zecori.events])

    def test_a_pending_task_created_in_the_spool_blocks_a_second_task(self):
        spool = loop.Spool(None)
        spool.save([{'kind': 'execution', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'detail': {'decisionId': 'd', 'state': 'task_created'}}])
        class Down(FakeZecori):
            def event(self, kind, sub, period, detail):
                if detail.get('state') == 'task_created':
                    raise RuntimeError('down')
                return super().event(kind, sub, period, detail)
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            loop.run_pass(Down({'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-b', 'period': '2026-12-05', 'choice': 'cancel', 'periodEnded': False}]}), FakeTelegram(), f'cat >> {tasks}', spool=spool)
            self.assertFalse(tasks.exists())

    def test_a_recorded_move_disables_the_mapped_pool_only_after_the_period_end(self):
        """Finding 10 (spec acceptance): dry run against a temporary LAUNCH_POOLS_STATE."""
        with tempfile.TemporaryDirectory() as directory:
            state, tasks, launch = Path(directory) / 'pools.json', Path(directory) / 'tasks.jsonl', Path(directory) / 'launch.py'
            launch.write_text(FAKE_LAUNCH)
            move = {'decisionId': 'd-move', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'anchor': 'a', 'targetPools': ['pool-a', '--all', 'pool-b']}
            previous = os.environ.get('LAUNCH_POOLS_STATE'); os.environ['LAUNCH_POOLS_STATE'] = str(state)
            try:
                early = FakeZecori({'actions': [{**move, 'periodEnded': False}]})
                loop.run_pass(early, FakeTelegram(), f'cat >> {tasks}', launch_cmd=(sys.executable, str(launch)))
                self.assertEqual((state.exists(), early.events), (False, []))
                ended = FakeZecori({'actions': [{**move, 'periodEnded': True}]})
                loop.run_pass(ended, FakeTelegram(), f'cat >> {tasks}', launch_cmd=(sys.executable, str(launch)))
            finally:
                if previous is None:
                    os.environ.pop('LAUNCH_POOLS_STATE', None)
                else:
                    os.environ['LAUNCH_POOLS_STATE'] = previous
            # Only the mapped pools (an option-shaped name is never passed), each with the decision as the reason.
            self.assertEqual(json.loads(state.read_text())['pools'], {pool: {'manual': True, 'reason': 'zecori decision d-move', 'hours': 8760.0} for pool in ('pool-a', 'pool-b')})
            # Each pool reported as it is disabled (round 9), then `done`.
            self.assertEqual([(e[3]['state'], e[3].get('pool'), e[3].get('result'), e[3].get('pools')) for e in ended.events],
                             [('started', None, None, None), ('pool_disabled', 'pool-a', None, None), ('pool_disabled', 'pool-b', None, None), ('done', None, 'pools_disabled', ['pool-a', 'pool-b'])])
            # Disabled by the loop itself: no agent task for it.
            self.assertFalse(tasks.exists())

    def test_a_move_without_a_mapped_pool_goes_to_an_agent(self):
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory) / 'tasks.jsonl'
            zecori = FakeZecori({'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'periodEnded': True, 'targetPools': []}]})
            loop.run_pass(zecori, FakeTelegram(), f'cat >> {tasks}', launch_cmd=('false',))
            self.assertEqual([e[3]['state'] for e in zecori.events], ['started', 'task_created'])
            self.assertEqual(json.loads(tasks.read_text())['decisionId'], 'd')

    def test_a_failed_pool_disable_is_not_reported(self):
        zecori = FakeZecori({'actions': [{'decisionId': 'd', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'periodEnded': True, 'targetPools': ['pool-a']}]})
        loop.run_pass(zecori, FakeTelegram(), '', launch_cmd=('false',))
        self.assertEqual([e[3]['state'] for e in zecori.events], ['started'])


class ReviewRoundNineTests(unittest.TestCase):
    def test_a_send_that_timed_out_is_reported_unknown_and_never_resent(self):
        """Finding 4: Telegram may have accepted it; a second copy with live buttons must not follow."""
        import urllib.error
        def timeout(url, body=None, token=None, opener=None):
            raise urllib.error.URLError(TimeoutError('timed out'))
        original = loop.http_json
        loop.http_json = timeout
        try:
            spool = loop.Spool(None)
            zecori = FakeZecori({'cards': [CARD]})
            loop.run_pass(zecori, loop.Telegram('TOKEN', '1'), '', spool=spool, log=lambda *a, **k: None)
        finally:
            loop.http_json = original
        self.assertEqual(zecori.events, [('card_sent', 'pro-a', '2026-12-07', {'nonce': 'nonce-nonce-nonce-1', 'anchor': '2026-12-07@v1'}),
                                         ('card_delivered', 'pro-a', '2026-12-07', {'unknown': True, 'anchor': '2026-12-07@v1'})])
        self.assertEqual(spool.load(), [])

    def test_a_gateway_502_after_acceptance_is_reported_unknown_and_never_resent(self):
        import io, urllib.error
        from unittest.mock import patch

        accepted = []
        def gateway_error(url, body=None, token=None, opener=None):
            accepted.append(body)
            raise urllib.error.HTTPError(url, 502, 'Bad Gateway', {}, io.BytesIO(b'{"ok":false,"error_code":502}'))

        class DeliveryAwareZecori(FakeZecori):
            def plan(self, dry_run=False):
                if any(event[0] == 'card_delivered' for event in self.events):
                    return {'cards': []}
                return super().plan(dry_run)

        zecori = DeliveryAwareZecori({'cards': [CARD]})
        spool = loop.Spool(None)
        with patch.object(loop, 'http_json', gateway_error):
            telegram = loop.Telegram('TOKEN', '1')
            loop.run_pass(zecori, telegram, '', spool=spool, log=lambda _: None)
            zecori.answer = {'cards': [{**CARD, 'resend': True, 'attempt': 1}]}
            loop.run_pass(zecori, telegram, '', spool=spool, log=lambda _: None)
        self.assertEqual(len(accepted), 1)
        self.assertEqual(zecori.events[-1], ('card_delivered', 'pro-a', '2026-12-07', {'unknown': True, 'anchor': CARD['anchor']}))
        self.assertEqual(spool.load(), [])

    def test_a_send_that_never_left_is_retried_later(self):
        import urllib.error
        def refused(url, body=None, token=None, opener=None):
            raise urllib.error.URLError(ConnectionRefusedError('refused'))
        original = loop.http_json
        loop.http_json = refused
        try:
            spool = loop.Spool(None)
            zecori = FakeZecori({'cards': [CARD]})
            loop.run_pass(zecori, loop.Telegram('TOKEN', '1'), '', spool=spool, log=lambda *a, **k: None)
        finally:
            loop.http_json = original
        self.assertEqual([e[0] for e in zecori.events], ['card_sent'])
        self.assertEqual(spool.load(), [])

    def test_a_crash_mid_send_leaves_an_unknown_delivery_for_the_next_pass(self):
        class Crash(BaseException):
            pass
        class Dying(FakeTelegram):
            def send(self, text, buttons):
                raise Crash()
        with tempfile.TemporaryDirectory() as directory:
            spool = loop.Spool(str(Path(directory) / 'spool.json'))
            with self.assertRaises(Crash):
                loop.run_pass(FakeZecori({'cards': [CARD]}), Dying(), '', spool=spool)
            # The next pass replays it before planning: Zecori records the delivery as unknown, so its plan offers no
            # resend (without the replay it would: the card was reserved and never reported).
            class Planner(FakeZecori):
                def plan(self, dry_run=False):
                    delivered = any(e[0] == 'card_delivered' for e in self.events)
                    return {'cards': [] if delivered else [{**CARD, 'resend': True, 'attempt': 1}]}
            zecori, telegram = Planner({}), FakeTelegram()
            loop.run_pass(zecori, telegram, '', spool=spool)
            self.assertEqual(zecori.events, [('card_delivered', 'pro-a', '2026-12-07', {'unknown': True, 'anchor': '2026-12-07@v1'})])
            self.assertEqual(telegram.sent, [])

    def test_a_partly_executed_move_reports_each_pool_and_skips_it_on_the_retry(self):
        """Finding 5: pool-a disabled, pool-b failed; the next pass disables pool-b only."""
        calls = []
        def run(command, **kwargs):
            pool = command[command.index('--disable') + 1]
            calls.append(pool)
            return subprocess.CompletedProcess(command, 1 if pool == 'pool-b' and calls.count('pool-b') == 1 else 0)
        move = {'decisionId': 'd', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'periodEnded': True, 'anchor': 'a', 'targetPools': ['pool-a', 'pool-b']}
        first = FakeZecori({'actions': [move]})
        loop.run_pass(first, FakeTelegram(), '', run=run)
        self.assertEqual([(e[3]['state'], e[3].get('pool')) for e in first.events], [('started', None), ('pool_disabled', 'pool-a')])
        second = FakeZecori({'actions': [{**move, 'poolsDisabled': ['pool-a']}]})
        loop.run_pass(second, FakeTelegram(), '', run=run)
        self.assertEqual(calls, ['pool-a', 'pool-b', 'pool-b'])
        self.assertEqual([(e[3]['state'], e[3].get('pool')) for e in second.events], [('started', None), ('pool_disabled', 'pool-b'), ('done', None)])
        self.assertEqual(second.events[-1][3]['pools'], ['pool-a', 'pool-b'])

    def test_a_pool_report_still_in_the_spool_is_not_disabled_again(self):
        spool = loop.Spool(None)
        spool.save([{'kind': 'execution', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'detail': {'decisionId': 'd', 'state': 'pool_disabled', 'pool': 'pool-a'}}])
        class Down(FakeZecori):
            def event(self, kind, sub, period, detail):
                if detail.get('state') == 'pool_disabled':
                    raise RuntimeError('down')
                return super().event(kind, sub, period, detail)
        calls = []
        run = lambda command, **kwargs: (calls.append(command[command.index('--disable') + 1]), subprocess.CompletedProcess(command, 0))[1]
        move = {'decisionId': 'd', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'move', 'periodEnded': True, 'anchor': 'a', 'targetPools': ['pool-a', 'pool-b']}
        loop.run_pass(Down({'actions': [move]}), FakeTelegram(), '', run=run, spool=spool)
        self.assertEqual(calls, ['pool-b'])

    def test_lapsed_decisions_are_said_and_never_run(self):
        logged = []
        lapsed = {'decisionId': 'd', 'subscriptionId': 'pro-a', 'period': '2026-12-07', 'choice': 'cancel', 'lapse': 'missed', 'label': 'x'}
        zecori = FakeZecori({'lapsed': [lapsed]})
        loop.run_pass(zecori, FakeTelegram(), 'false', log=logged.append)
        self.assertEqual(zecori.events, [])
        self.assertTrue(any('missed' in line for line in logged))


if __name__ == '__main__':
    unittest.main()

"""Pool-exhausted Telegram signal: fire once, recover once, no repeats, no fire on missing evidence."""
import io
import os
import unittest
from unittest.mock import patch

from test_seat_budget import NOW, seat


def pool(count=2, exhausted=()):
    inventory = {f'seat-{n}': {'status': 'active'} for n in range(count)}
    obs = {account: {'fetched': NOW, 'buckets': {'7d': (1 if account in exhausted else .5, NOW + 3600)}}
           for account in inventory}
    return inventory, obs


class PoolSignalEvaluateTests(unittest.TestCase):
    def test_fires_once_when_every_seat_is_exhausted(self):
        inventory, obs = pool(exhausted=('seat-0', 'seat-1'))
        state, result = seat.evaluate({}, obs, inventory, set(), NOW)
        self.assertEqual(result['pool_signal'], 'fire')
        self.assertTrue(state['pool_signal']['active'])

    def test_no_repeat_while_the_pool_stays_exhausted(self):
        inventory, obs = pool(exhausted=('seat-0', 'seat-1'))
        state, result = seat.evaluate({}, obs, inventory, set(), NOW)
        self.assertEqual(result['pool_signal'], 'fire')
        for _ in range(3):
            state, result = seat.evaluate(state, obs, inventory, set(), NOW)
            self.assertIsNone(result['pool_signal'])
            self.assertTrue(state['pool_signal']['active'])

    def test_recovers_once_when_a_seat_becomes_usable_again(self):
        inventory, obs = pool(exhausted=('seat-0', 'seat-1'))
        state, result = seat.evaluate({}, obs, inventory, set(), NOW)
        self.assertEqual(result['pool_signal'], 'fire')
        obs['seat-0']['buckets']['7d'] = (.4, NOW + 3600)
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['pool_signal'], 'recover')
        self.assertFalse(state['pool_signal']['active'])
        # Staying recovered does not repeat the message.
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertIsNone(result['pool_signal'])

    def test_missing_seat_evidence_never_fires_exhausted(self):
        inventory, obs = pool(count=3, exhausted=('seat-0', 'seat-1'))
        del obs['seat-2']  # seat-2 has no observation at all: unknown, not exhausted
        state, result = seat.evaluate({}, obs, inventory, set(), NOW)
        self.assertIsNone(result['pool_signal'])
        self.assertFalse(state['pool_signal']['active'])

    def test_missing_seat_evidence_does_not_clear_an_existing_fire(self):
        inventory, obs = pool(exhausted=('seat-0', 'seat-1'))
        state, result = seat.evaluate({}, obs, inventory, set(), NOW)
        self.assertEqual(result['pool_signal'], 'fire')
        inventory['seat-2'] = {'status': 'active'}  # a third seat with no observation at all
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertIsNone(result['pool_signal'])
        self.assertTrue(state['pool_signal']['active'])

    def test_malformed_persisted_signal_recovers_as_inactive(self):
        for raw in ({'pool_signal': 'bad'}, {'pool_signal': {'active': 'maybe'}}, {'pool_signal': None}):
            with self.subTest(raw=raw):
                state = seat.clean_state(raw, NOW)
                self.assertEqual(state['pool_signal'], {'active': False})


class PoolSignalTelegramTests(unittest.TestCase):
    def test_no_send_without_an_edge(self):
        calls = []
        seat.notify_pool_signal(None, send=lambda *a: calls.append(a))
        self.assertEqual(calls, [])

    def test_feature_stays_off_without_env_config(self):
        calls = []
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('AI_BILLS_TELEGRAM_BOT_TOKEN', None)
            os.environ.pop('AI_BILLS_TELEGRAM_CHAT_ID', None)
            seat.notify_pool_signal('fire', send=lambda *a: calls.append(a))
        self.assertEqual(calls, [])

    def test_shared_telegram_credentials_alone_do_not_enable_the_signal(self):
        calls = []
        with patch.dict(os.environ, {'AI_BILLS_TELEGRAM_BOT_TOKEN': 'tok', 'AI_BILLS_TELEGRAM_CHAT_ID': '123'}):
            os.environ.pop('AI_BILLS_POOL_SIGNAL', None)
            seat.notify_pool_signal('fire', send=lambda *a: calls.append(a))
        self.assertEqual(calls, [])

    def test_sends_fire_and_recover_messages_when_configured(self):
        calls = []
        with patch.dict(os.environ, {'AI_BILLS_POOL_SIGNAL': '1', 'AI_BILLS_TELEGRAM_BOT_TOKEN': 'tok', 'AI_BILLS_TELEGRAM_CHAT_ID': '123'}):
            seat.notify_pool_signal('fire', send=lambda *a: calls.append(a))
            seat.notify_pool_signal('recover', send=lambda *a: calls.append(a))
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][:2], ('tok', '123'))
        self.assertIn('exhausted', calls[0][2])
        self.assertIn('recovered', calls[1][2])

    def test_send_failure_is_swallowed_not_raised(self):
        with patch.dict(os.environ, {'AI_BILLS_POOL_SIGNAL': '1', 'AI_BILLS_TELEGRAM_BOT_TOKEN': 'tok', 'AI_BILLS_TELEGRAM_CHAT_ID': '123'}), \
             patch('sys.stderr', new_callable=io.StringIO) as err:
            def failing(*_args):
                raise RuntimeError('boom')
            seat.notify_pool_signal('fire', send=failing)
            self.assertIn('Telegram delivery failed', err.getvalue())


if __name__ == '__main__':
    unittest.main()

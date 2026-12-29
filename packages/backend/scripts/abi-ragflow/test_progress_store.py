import os
import tempfile
import unittest
from progress_store import ProgressStore

class ProgressTests(unittest.TestCase):
    def test_persistent_intent_and_exclusive_lock(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'progress.db')
            with ProgressStore(path) as store:
                store.create_manifest({'dataset_id':'d','cutoff_day':'2026-10-09','source_count':1,'historical_count':1}, [{'order_id':'1','fingerprint':'f','content':'正文','metadata':{}}])
                store.save('1', 'uploading', None)
                with self.assertRaisesRegex(RuntimeError, '已在运行'):
                    with ProgressStore(path): pass
            with ProgressStore(path) as store:
                self.assertEqual(store.counts(), {'uploading': 1})
                with self.assertRaisesRegex(RuntimeError, '不能覆盖'):
                    store.create_manifest({}, [])
                with self.assertRaises(ValueError):
                    store.save('1', 'verified', None)
                store.save('1', 'uploaded', 'document')
                store.save('1', 'parsing', 'document')
                store.save('1', 'verified', 'document')
                with self.assertRaisesRegex(RuntimeError, '状态倒退'):
                    store.save('1', 'uploading', None)
                self.assertEqual(store.counts(), {'verified': 1})

    def test_duplicate_source_rolls_back_manifest(self):
        with tempfile.TemporaryDirectory() as d:
            with ProgressStore(os.path.join(d, 'p.db')) as store:
                order = {'order_id':'1','fingerprint':'f','content':'正文','metadata':{}}
                with self.assertRaises(Exception):
                    store.create_manifest({'dataset_id':'d','cutoff_day':'2026-10-09','source_count':2,'historical_count':2}, [order,order])
                self.assertEqual(store.counts(), {})

if __name__ == '__main__': unittest.main()

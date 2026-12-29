from datetime import date
import os
import tempfile
import unittest
from unittest.mock import patch
from prepare_manifest import created_day, prepare
from progress_store import ProgressStore

class TestManifest(unittest.TestCase):
 def test_dates(self):
  self.assertEqual(created_day('202404130000'), date(2024,4,13))
  self.assertEqual(created_day('2026-10-08T16:01:00Z'), date(2026,10,9))
  with self.assertRaises(ValueError): created_day('202602300000')
 def test_manifest_records_scope_and_fails_invalid(self):
  rows=[{'DDBH':'a','xtsj_':'202404130000'},{'DDBH':'b','xtsj_':'20261009000000'}]
  src={'database':'huanyuimsdb','source_count':2,'source_time':'2026-12-09','orders':rows}
  with tempfile.TemporaryDirectory() as d, ProgressStore(os.path.join(d,'x.db')) as store:
   with patch('prepare_manifest.build_cards', return_value=[{'order_id':'a','sha256':'x','content':'y','metadata':{}}]):
    result=prepare(src,date(2026,10,9),'dataset',store)
   self.assertEqual(result['historical_count'],1)
   self.assertEqual(store.counts(),{'pending':1})

if __name__ == '__main__': unittest.main()

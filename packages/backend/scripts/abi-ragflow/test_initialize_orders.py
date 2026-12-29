import os,tempfile,unittest
from initialize_orders import process_one
from progress_store import ProgressStore

class Target:
 def __init__(self, existing=None): self.existing=existing;self.calls=[]
 def find(self,_): return self.existing
 def upload(self,*_): self.calls.append('upload');return 'doc'
 def verify_source(self,*_): self.calls.append('source')
 def set_metadata(self,*_): self.calls.append('metadata')
 def parse(self,*_): self.calls.append('parse')
 def wait_and_verify(self,*_): self.calls.append('verify')

def row(store): return store.db.execute('SELECT order_id,fingerprint,content,metadata,state,document_id FROM orders').fetchone()
class WorkerTests(unittest.TestCase):
 def test_new_order_and_recovery(self):
  with tempfile.TemporaryDirectory() as d, ProgressStore(os.path.join(d,'p.db')) as store:
   store.create_manifest({'dataset_id':'d','cutoff_day':'2026-10-09','source_count':1,'historical_count':1},[{'order_id':'A','fingerprint':'f','content':'c','metadata':{}}])
   t=Target();process_one(store,t,row(store));self.assertEqual(store.counts(),{'verified':1});self.assertEqual(t.calls,['upload','source','metadata','parse','verify'])
 def test_uncertain_upload_never_repeated(self):
  with tempfile.TemporaryDirectory() as d, ProgressStore(os.path.join(d,'p.db')) as store:
   store.create_manifest({'dataset_id':'d','cutoff_day':'2026-10-09','source_count':1,'historical_count':1},[{'order_id':'A','fingerprint':'f','content':'c','metadata':{}}]);store.save('A','uploading',None)
   t=Target()
   with self.assertRaisesRegex(RuntimeError,'结果不明'):process_one(store,t,row(store))
   self.assertEqual(t.calls,[])
   t=Target({'id':'doc'});process_one(store,t,row(store));self.assertNotIn('upload',t.calls)
 def test_uncertain_parse_never_repeated(self):
  with tempfile.TemporaryDirectory() as d, ProgressStore(os.path.join(d,'p.db')) as store:
   store.create_manifest({'dataset_id':'d','cutoff_day':'2026-10-09','source_count':1,'historical_count':1},[{'order_id':'A','fingerprint':'f','content':'c','metadata':{}}]);store.save('A','uploaded','doc');store.save('A','parsing','doc')
   t=Target({'id':'doc'});process_one(store,t,row(store));self.assertNotIn('parse',t.calls)
if __name__=='__main__': unittest.main()

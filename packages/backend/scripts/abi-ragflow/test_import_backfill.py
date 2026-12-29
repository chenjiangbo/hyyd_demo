import json
import os
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import import_backfill


class FakeTarget:
    index = {}
    def __init__(self,*args): self.index = dict(type(self).index)
    def prime_index(self): pass


class BackfillTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); d=self.tmp.name
        self.base=os.path.join(d,'base.db'); self.candidate=os.path.join(d,'candidate.db'); self.state=os.path.join(d,'state.db')
        b=sqlite3.connect(self.base); b.executescript('CREATE TABLE manifest(key TEXT,value TEXT); CREATE TABLE orders(order_id TEXT,document_id TEXT,state TEXT);')
        b.executemany('INSERT INTO manifest VALUES (?,?)', [(k,json.dumps(v)) for k,v in {'status':'complete','dataset_id':'dataset','historical_count':1}.items()]); b.execute("INSERT INTO orders VALUES('old','old-id','verified')"); b.commit(); b.close()
        self.extra=os.path.join(d,'extra.db'); e=sqlite3.connect(self.extra); e.executescript('CREATE TABLE manifest(key TEXT,value TEXT); CREATE TABLE orders(order_id TEXT,document_id TEXT,state TEXT);'); e.executemany('INSERT INTO manifest VALUES (?,?)',[(k,json.dumps(v)) for k,v in {'status':'complete','dataset_id':'dataset','historical_count':0}.items()]); e.commit(); e.close()
        c=sqlite3.connect(self.candidate); c.executescript('CREATE TABLE manifest(key TEXT,value TEXT); CREATE TABLE orders(order_id TEXT,fingerprint TEXT,content TEXT,metadata TEXT,action TEXT);')
        c.executemany('INSERT INTO manifest VALUES (?,?)', [(k,json.dumps(v)) for k,v in {'status':'prepared','dataset_id':'dataset','source_time':'t','source_count':2,'counts':{'new':1}}.items()]); c.execute("INSERT INTO orders VALUES('new','hash','content','{}','new')"); c.commit(); c.close()
        FakeTarget.index={'old.txt':'old-id'}
    def tearDown(self): self.tmp.cleanup()
    def run_job(self):
        with patch.object(sys,'argv',['import_backfill','--baseline',self.base,'--completed-backfill',self.extra,'--candidates',self.candidate,'--state-db',self.state]), patch.dict(os.environ,{'RAGFLOW_API_BASE_URL':'http://test','RAGFLOW_API_KEY':'test'}), patch.object(import_backfill,'RagflowTarget',FakeTarget): import_backfill.main()
    def test_missing_historical_document_stops_before_upload(self):
        FakeTarget.index={}
        with patch.object(import_backfill,'process_one') as process:
            with self.assertRaisesRegex(RuntimeError,'目标历史文档'): self.run_job()
            process.assert_not_called()
    def test_unknown_target_document_stops_before_upload(self):
        FakeTarget.index['unexpected.txt']='other'
        with patch.object(import_backfill,'process_one') as process:
            with self.assertRaisesRegex(RuntimeError,'清单之外'): self.run_job()
            process.assert_not_called()
    def test_success_then_repeated_run_does_not_upload_again(self):
        def process(store,target,row):
            store.save(row[0],'uploading',None)
            store.save(row[0],'uploaded','new-id')
            store.save(row[0],'parsing','new-id')
            target.index[row[0]+'.txt']='new-id'
            store.save(row[0],'verified','new-id')
        with patch.object(import_backfill,'process_one',side_effect=process) as call:
            self.run_job(); self.run_job()
            self.assertEqual(call.call_count,1)

if __name__ == '__main__': unittest.main()

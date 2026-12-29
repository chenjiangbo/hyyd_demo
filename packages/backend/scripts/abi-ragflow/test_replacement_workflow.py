import hashlib
import os
import sqlite3
import tempfile
import unittest
from replacement_workflow import replace_order
from replacement_store import ReplacementStore

class Store:
    def __init__(self): self.state=None;self.upload=False;self.parse=False
    def load(self,k):return self.state
    def save(self,k,phase,doc):self.state=(phase,doc)
    def was_upload_attempted(self,k):return self.upload
    def mark_upload_attempted(self,k):self.upload=True
    def was_parse_attempted(self,k):return self.parse
    def mark_parse_attempted(self,k):self.parse=True

class Remote:
    def __init__(self):self.original='old';self.staged=None;self.parsed=False;self.activated=False;self.fail_delete=False
    def assert_original(self,k,id,fp):
        if self.original!=id:raise RuntimeError('original mismatch')
    def find_staging(self,k):return self.staged
    def upload_staging(self,k,c):self.staged='new';return 'new'
    def verify_source(self,id,fp):pass
    def disable_staging(self,k,id):pass
    def set_metadata(self,id,m):pass
    def parse_status(self,k,id):return 'completed' if self.parsed else 'unstarted'
    def start_parse(self,id):self.parsed=True
    def wait_and_verify(self,k,id,c,m):
        if not self.parsed:raise RuntimeError('not parsed')
    def assert_staged(self,k,id,fp,c,m):
        if self.staged!=id:raise RuntimeError('staging missing')
    def find_original(self,k):return self.original
    def delete_original(self,id):
        self.original=None
        if self.fail_delete:self.fail_delete=False;raise TimeoutError('response lost')
    def activate_or_verify(self,staging,k,id):self.staged=None;self.original=id;self.activated=True
    def verify_final(self,k,id,fp,c,m):
        if not self.activated or self.original!=id:raise RuntimeError('not active')

class ReplacementTests(unittest.TestCase):
    def test_response_lost_after_delete_resumes_without_second_delete(self):
        store=Store();remote=Remote();remote.fail_delete=True
        content='new content';order={'order_id':'order','old_document_id':'old','old_fingerprint':'oldhash','content':content,'fingerprint':hashlib.sha256(content.encode()).hexdigest(),'metadata':{}}
        with self.assertRaises(TimeoutError):replace_order(store,remote,order)
        self.assertEqual(store.state,('delete_intent','new'))
        self.assertEqual(replace_order(store,remote,order),'new')
        self.assertEqual(store.state,('verified','new'))
        self.assertEqual(replace_order(store,remote,order),'new')

    def test_persisted_state_recovers_after_process_reopen(self):
        with tempfile.TemporaryDirectory() as root:
            path=os.path.join(root,'state.db'); remote=Remote();remote.fail_delete=True
            content='new content';order={'order_id':'order','old_document_id':'old','old_fingerprint':'oldhash','content':content,'fingerprint':hashlib.sha256(content.encode()).hexdigest(),'metadata':{}}
            db=sqlite3.connect(path);store=ReplacementStore(db)
            with self.assertRaises(TimeoutError):replace_order(store,remote,order)
            db.close()
            db=sqlite3.connect(path);store=ReplacementStore(db)
            self.assertEqual(store.load('order'),('delete_intent','new'))
            self.assertEqual(replace_order(store,remote,order),'new')
            self.assertEqual(store.load('order'),('verified','new'));db.close()

    def test_uncertain_upload_is_not_retried_blindly(self):
        store=Store();remote=Remote()
        content='new content';order={'order_id':'order','old_document_id':'old','old_fingerprint':'oldhash','content':content,'fingerprint':hashlib.sha256(content.encode()).hexdigest(),'metadata':{}}
        def lost_upload(name,body):raise TimeoutError('upload result unknown')
        remote.upload_staging=lost_upload
        with self.assertRaises(TimeoutError):replace_order(store,remote,order)
        with self.assertRaisesRegex(RuntimeError,'上传结果不明'):replace_order(store,remote,order)

if __name__=='__main__':unittest.main()

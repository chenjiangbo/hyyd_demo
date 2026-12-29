import contextlib
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import prepare_backfill


class BackfillMetadataTest(unittest.TestCase):
    def test_metadata_only_change_is_included(self):
        with tempfile.TemporaryDirectory() as d:
            baseline=os.path.join(d,'base.db'); extra=os.path.join(d,'extra.db'); output=os.path.join(d,'out.db')
            for path, status, count in [(baseline,'complete',1),(extra,'complete',0)]:
                c=sqlite3.connect(path);c.executescript('CREATE TABLE manifest(key TEXT,value TEXT);CREATE TABLE orders(order_id TEXT,fingerprint TEXT,document_id TEXT,metadata TEXT,state TEXT);')
                c.executemany('INSERT INTO manifest VALUES(?,?)',[(k,json.dumps(v)) for k,v in {'status':status,'dataset_id':'ds','historical_count':count}.items()])
                if count:c.execute('INSERT INTO orders VALUES(?,?,?,?,?)',('A','same','doc',json.dumps({'hospital':'old'}),'verified'))
                c.commit();c.close()
            events=[{'type':'start','database':'huanyuimsdb','source_count':1,'source_time':'now'}]
            events += [{'type':'dimension','name':str(i),'rows':[]} for i in range(5)]
            events += [{'type':'page','orders':[{'DDBH':'A'}],'medical':[]},{'type':'end','source_count':1}]
            card={'order_id':'A','sha256':'same','content':'body','metadata':{'hospital':'new'}}
            with patch.object(sys,'argv',['prepare_backfill','--baseline',baseline,'--completed-backfill',extra,'--output',output]),patch.object(sys,'stdin',io.StringIO('\n'.join(json.dumps(x) for x in events))),patch.object(prepare_backfill,'build_medical_cards',return_value=[card]),contextlib.redirect_stdout(io.StringIO()):
                prepare_backfill.main()
            c=sqlite3.connect(output)
            self.assertEqual(c.execute('SELECT order_id,action FROM orders').fetchall(),[('A','changed')])
            c.close()

if __name__=='__main__': unittest.main()

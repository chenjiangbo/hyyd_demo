import unittest
from unittest.mock import patch
from ragflow_target import RagflowTarget

class Response:
    def __init__(self, page, duplicate=False, changed=False):self.page=page;self.duplicate=duplicate;self.changed=changed
    def raise_for_status(self): pass
    def json(self):
        start=(self.page-1)*100
        ids=list(range(start,min(start+100,205)))
        if self.duplicate and self.page==2:ids[0]=0
        return {'code':0,'data':{'total':206 if self.changed and self.page==2 else 205,'docs':[{'name':str(i)+'.txt','id':str(i)} for i in ids]}}

class IndexTest(unittest.TestCase):
    def target(self):return RagflowTarget('http://localhost','key','dataset')
    def test_complete(self):
        with patch('ragflow_target.requests.get',side_effect=lambda *a,**k:Response(k['params']['page'])):
            t=self.target();t.prime_index();self.assertEqual(len(t.index),205)
    def test_duplicate_fails(self):
        with patch('ragflow_target.requests.get',side_effect=lambda *a,**k:Response(k['params']['page'],duplicate=True)):
            with self.assertRaisesRegex(RuntimeError,'重复'):self.target().prime_index()
    def test_changing_total_fails(self):
        with patch('ragflow_target.requests.get',side_effect=lambda *a,**k:Response(k['params']['page'],changed=True)):
            with self.assertRaisesRegex(RuntimeError,'总数发生变化'):self.target().prime_index()
if __name__=='__main__':unittest.main()

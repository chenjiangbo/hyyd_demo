import unittest
from unittest.mock import patch
from ragflow_replacement_target import RagflowReplacementTarget
from ragflow_target import RagflowTarget

class ExactLookupTest(unittest.TestCase):
    def test_exact_name_ignores_unrelated_results(self):
        target=RagflowTarget('http://localhost','key','dataset');target.index={'A.txt':'1'};adapter=RagflowReplacementTarget(target)
        with patch.object(target,'_json',return_value={'docs':[{'name':'other.txt','id':'x'},{'name':'A.txt','id':'1'}]}):
            self.assertEqual(adapter.find_original('A'),'1')
            self.assertEqual(adapter.find_original('missing'),None)
    def test_duplicate_or_truncated_response_fails(self):
        for docs in [[{'name':'A.txt','id':'1'},{'name':'A.txt','id':'2'}],[{'name':'A.txt','id':str(i)} for i in range(100)]]:
            target=RagflowTarget('http://localhost','key','dataset');target.index={'A.txt':'1'}
            with patch.object(target,'_json',return_value={'docs':docs}):
                with self.assertRaises(RuntimeError):RagflowReplacementTarget(target).find_original('A')

if __name__=='__main__':unittest.main()

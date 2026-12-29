import json,os,pathlib,tempfile,unittest
from unittest.mock import patch
import daily_sync

class DailySyncTest(unittest.TestCase):
    def run_case(self, fail):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d); state=root/'state.json'; candidate=root/'candidate.db';candidate.touch()
            original={'version':1,'watermark':'2026-12-24 22:07:54','baseline':'/baseline','backfills':['/old-new'],'replacements':['/old-changed'], 'active':{'id':'batch','from':'2026-12-24 22:07:54','candidate':str(candidate),'new':str(root/'new.db'),'changed':str(root/'changed.db')}}
            state.write_text(json.dumps(original));seen=[]
            def run(args):
                seen.append(args[1])
                if fail and args[1].endswith('run_replacements.py'):raise RuntimeError('failure')
            info={'status':'prepared','from':original['watermark'],'source_time':'2026-12-25 02:00:00','counts':{'new':1,'changed':1,'unchanged':0}}
            argv=['daily_sync.py','--state',str(state),'--source-script','/read.js','--container','backend']
            with patch.dict(os.environ,{'RAGFLOW_API_BASE_URL':'http://example','RAGFLOW_API_KEY':'test'}),patch('sys.argv',argv),patch.object(daily_sync,'candidate_info',return_value=info),patch.object(daily_sync,'call',side_effect=run):
                if fail:
                    with self.assertRaises(RuntimeError): daily_sync.main()
                else: daily_sync.main()
            after=json.loads(state.read_text());self.assertEqual(len(seen),2)
            if fail:self.assertEqual(after,original)
            else:self.assertIsNone(after['active']);self.assertEqual(after['watermark'],info['source_time']);self.assertIn(original['active']['new'],after['backfills']);self.assertIn(original['active']['changed'],after['replacements'])
    def test_empty_batch_skips_all_target_calls(self):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d); state=root/'state.json'; candidate=root/'candidate.db';candidate.touch()
            initial={'version':1,'watermark':'2026-12-24 22:07:54','baseline':'/baseline','backfills':['/old-new'],'replacements':['/old-changed'],'active':{'id':'empty','from':'2026-12-24 22:07:54','candidate':str(candidate),'new':str(root/'new.db'),'changed':str(root/'changed.db')}}
            state.write_text(json.dumps(initial))
            info={'status':'prepared','from':initial['watermark'],'source_time':'2026-12-25 02:00:00','counts':{'new':0,'changed':0,'unchanged':0}}
            with patch.dict(os.environ,{'RAGFLOW_API_BASE_URL':'http://example','RAGFLOW_API_KEY':'test'}),patch('sys.argv',['daily_sync.py','--state',str(state),'--source-script','/read.js','--container','backend']),patch.object(daily_sync,'candidate_info',return_value=info),patch.object(daily_sync,'call') as call:
                daily_sync.main();call.assert_not_called()
            after=json.loads(state.read_text());self.assertEqual(after['watermark'],info['source_time']);self.assertEqual(after['backfills'],initial['backfills']);self.assertEqual(after['replacements'],initial['replacements'])
    def test_success_commits_watermark(self): self.run_case(False)
    def test_failure_preserves_batch_and_watermark(self): self.run_case(True)
if __name__=='__main__':unittest.main()

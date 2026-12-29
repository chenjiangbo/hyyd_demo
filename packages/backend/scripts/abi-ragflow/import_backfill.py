"""Resume a verified backfill without altering the historical initialization manifest."""
import argparse
import json
import os
import shutil
import sqlite3
import sys
from initialize_orders import process_one
from progress_store import ProgressStore
from ragflow_target import RagflowTarget


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--baseline', required=True)
    parser.add_argument('--completed-backfill', required=True, action='append')
    parser.add_argument('--completed-replacements', default=[], action='append')
    parser.add_argument('--candidates', required=True)
    parser.add_argument('--state-db', required=True)
    args = parser.parse_args()
    if any(not os.path.isabs(x) for x in [args.baseline,args.candidates,args.state_db]+args.completed_backfill+args.completed_replacements): raise RuntimeError('路径必须为绝对路径')
    base = sqlite3.connect('file:'+args.baseline+'?mode=ro',uri=True)
    candidate = sqlite3.connect('file:'+args.candidates+'?mode=ro',uri=True)
    bm = {k:json.loads(v) for k,v in base.execute('SELECT key,value FROM manifest')}
    cm = {k:json.loads(v) for k,v in candidate.execute('SELECT key,value FROM manifest')}
    if bm.get('status')!='complete' or cm.get('status')!='prepared' or bm.get('dataset_id') != cm.get('dataset_id'): raise RuntimeError('基线或待导入清单状态无效')
    baseline = dict(base.execute("SELECT order_id,document_id FROM orders WHERE state='verified'"))
    if len(baseline) != bm['historical_count'] or any(not x for x in baseline.values()): raise RuntimeError('历史清单不完整')
    for extra_path in args.completed_backfill:
        extra=sqlite3.connect('file:'+extra_path+'?mode=ro',uri=True)
        em={k:json.loads(v) for k,v in extra.execute('SELECT key,value FROM manifest')}
        rows=list(extra.execute("SELECT order_id,document_id FROM orders WHERE state='verified'")); extra.close()
        if em.get('status')!='complete' or em.get('dataset_id')!=bm['dataset_id'] or len(rows)!=em.get('historical_count'): raise RuntimeError('补导清单不完整')
        for order_id,document_id in rows:
            if order_id in baseline or not document_id: raise RuntimeError('补导清单存在重复或文档缺失')
            baseline[order_id]=document_id
    for replacement_path in args.completed_replacements:
        changes=sqlite3.connect('file:'+replacement_path+'?mode=ro',uri=True)
        ci={k:json.loads(v) for k,v in changes.execute('SELECT key,value FROM run_info')}
        if ci.get('dataset_id')!=bm['dataset_id']:raise RuntimeError('替换记录数据集不一致')
        rows=list(changes.execute("SELECT o.order_id,r.new_id,o.old_document_id FROM run_orders o JOIN replacements r ON r.order_id=o.order_id WHERE r.phase='verified'"))
        total=changes.execute('SELECT COUNT(*) FROM run_orders').fetchone()[0];changes.close()
        if total!=ci.get('count') or len(rows)!=total:raise RuntimeError('替换任务尚未全部核验')
        for order_id,document_id,old_id in rows:
            if baseline.get(order_id)!=old_id or not document_id:raise RuntimeError('替换记录与已有清单冲突')
            baseline[order_id]=document_id
    new = list(candidate.execute("SELECT order_id,fingerprint,content,metadata FROM orders WHERE action='new'"))
    if len(new)!=cm['counts']['new'] or set(baseline).intersection(x[0] for x in new): raise RuntimeError('新增清单不一致')
    base.close(); candidate.close()
    with ProgressStore(args.state_db) as store:
        existing = dict(store.db.execute('SELECT key,value FROM manifest'))
        if not existing:
            orders = [{'order_id':x[0], 'fingerprint':x[1], 'content':x[2], 'metadata':json.loads(x[3])} for x in new]
            store.create_manifest({'dataset_id':cm['dataset_id'],'cutoff_day':cm['source_time'],'source_count':cm['source_count'],'historical_count':len(new),'status':'prepared'},orders)
        else:
            saved={k:json.loads(v) for k,v in existing.items()}
            if saved.get('dataset_id') != cm['dataset_id'] or saved.get('cutoff_day') != cm['source_time'] or saved.get('historical_count') != len(new): raise RuntimeError('恢复清单不匹配')
            if saved.get('status') == 'complete': print('新增订单已完成'); return
            if saved.get('status') not in ('prepared','running'): raise RuntimeError('恢复状态不合法')
        base_url=os.environ.get('RAGFLOW_API_BASE_URL'); api_key=os.environ.get('RAGFLOW_API_KEY')
        if not base_url or not api_key: raise RuntimeError('RAGFlow 配置不完整')
        target=RagflowTarget(base_url,api_key,cm['dataset_id']); target.prime_index()
        expected_base={key+'.txt':value for key,value in baseline.items()}
        if any(target.index.get(key)!=value for key,value in expected_base.items()): raise RuntimeError('目标历史文档与初始化清单不一致')
        allowed=set(expected_base)|{x[0]+'.txt' for x in new}
        if set(target.index)-allowed: raise RuntimeError('目标包含清单之外的文档，停止处理')
        with store.db: store.db.execute("UPDATE manifest SET value=? WHERE key='status'",(json.dumps('running'),))
        while True:
            if shutil.disk_usage(args.state_db).free<5*1024**3: raise RuntimeError('剩余磁盘空间不足')
            row=store.db.execute("SELECT order_id,fingerprint,content,metadata,state,document_id FROM orders WHERE state!='verified' ORDER BY order_id LIMIT 1").fetchone()
            if row is None: break
            process_one(store,target,row)
            done=store.counts().get('verified',0)
            if done%100==0: print('新增订单已核验',done,'/',len(new),flush=True)
        # The in-memory index is updated after each successful upload.
        # Avoid listing the complete dataset a second time.
        expected=dict(expected_base)
        expected.update({order_id+'.txt':doc_id for order_id,doc_id in store.db.execute('SELECT order_id,document_id FROM orders')})
        if target.index != expected: raise RuntimeError('目标文档与完整清单不一致')
        with store.db: store.db.execute("UPDATE manifest SET value=? WHERE key='status'",(json.dumps('complete'),))
        print('新增订单全部入库并核验',len(new),flush=True)


if __name__ == '__main__':
    try: main()
    except Exception as exc:
        print('新增订单导入停止：'+str(exc),file=sys.stderr,flush=True)
        raise SystemExit(1)

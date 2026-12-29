"""Serial production initializer. Resume safely using a durable manifest."""
import argparse
import hashlib
import json
import os
import sys
import shutil
import time
from progress_store import ProgressStore
from ragflow_target import RagflowTarget


def process_one(store, target, row):
    order_id, fingerprint, content, metadata_json, state, document_id = row
    metadata = json.loads(metadata_json)
    document = target.find(order_id)
    if document_id and (not document or document.get('id') != document_id):
        raise RuntimeError('目标文档与进度记录不一致：' + order_id)
    if state == 'uploading' and document is None:
        raise RuntimeError('上次上传结果不明，需核实后恢复：' + order_id)
    if document is None:
        if state != 'pending': raise RuntimeError('目标文档丢失：' + order_id)
        store.save(order_id, 'uploading', None)
        document_id = target.upload(order_id, content)
    else:
        document_id = document['id']
    target.verify_source(document_id, fingerprint)
    if state != 'parsing':
        store.save(order_id, 'uploaded', document_id)
        target.set_metadata(document_id, metadata)
        store.save(order_id, 'parsing', document_id)
        target.parse(document_id)
    # On a resumed parsing state, never submit a second parse request.
    target.wait_and_verify(order_id, document_id, content, metadata)
    store.save(order_id, 'verified', document_id)


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--state-db', required=True)
    args = p.parse_args()
    base = os.environ.get('RAGFLOW_API_BASE_URL')
    key = os.environ.get('RAGFLOW_API_KEY')
    if not base or not key or not os.path.isabs(args.state_db): raise RuntimeError('RAGFlow 配置或进度路径不完整')
    with ProgressStore(args.state_db) as store:
        manifest = {k:json.loads(v) for k,v in store.db.execute('SELECT key,value FROM manifest')}
        if manifest.get('status') not in ('prepared','running') or not manifest.get('dataset_id'):
            raise RuntimeError('初始化清单未准备好')
        total = store.db.execute('SELECT COUNT(*) FROM orders').fetchone()[0]
        if total != manifest.get('historical_count') or not total: raise RuntimeError('初始化清单数量异常')
        target = RagflowTarget(base,key,manifest['dataset_id'])
        target.prime_index()
        with store.db: store.db.execute("UPDATE manifest SET value=? WHERE key='status'", (json.dumps('running'),))
        while True:
            if shutil.disk_usage(args.state_db).free < 5 * 1024**3:
                raise RuntimeError('剩余磁盘空间不足 5 GiB，初始化已停止')
            row = store.db.execute("SELECT order_id,fingerprint,content,metadata,state,document_id FROM orders WHERE state!='verified' ORDER BY order_id LIMIT 1").fetchone()
            if row is None: break
            process_one(store,target,row)
            counts=store.counts(); done=counts.get('verified',0)
            if done % 100 == 0: print('已入库并核验',done,'/',total,flush=True)
        # Do not declare completion until the target is independently enumerated.
        records=[]; page=1
        while True:
            docs=target._json('GET',target._path(),params={'page':page,'page_size':100})['docs']
            records.extend((x.get('name'),x.get('id')) for x in docs)
            if len(docs)<100: break
            page+=1
        expected={(order_id+'.txt',doc_id) for order_id,doc_id in store.db.execute('SELECT order_id,document_id FROM orders')}
        if len(records)!=total or len(set(records))!=total or set(records)!=expected:
            raise RuntimeError('知识库文档总量或订单映射与清单不一致')
        with store.db: store.db.execute("UPDATE manifest SET value=? WHERE key='status'", (json.dumps('complete'),))
        print('历史订单初始化完成',total,flush=True)

if __name__ == '__main__':
    try: main()
    except Exception as exc:
        print('初始化停止：'+str(exc),file=sys.stderr,flush=True)
        raise SystemExit(1)

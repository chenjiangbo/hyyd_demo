"""Prepare a read-only source reconciliation against the completed initialization.

Reads prepare_source.js JSONL from stdin and never writes to the source or RAGFlow.
The output database contains patient-related content and must remain private.
"""
import argparse
import json
import os
import sqlite3
import sys
from medical_document_v2 import build_medical_cards


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--baseline', required=True)
    p.add_argument('--completed-backfill', required=True, action='append')
    p.add_argument('--completed-replacements', default=[], action='append')
    p.add_argument('--incremental', action='store_true', help='输入为 read_incremental_source.js 的增量一致性快照')
    p.add_argument('--output', required=True)
    a = p.parse_args()
    if not all(os.path.isabs(x) for x in [a.baseline, a.output] + a.completed_backfill + a.completed_replacements):
        raise RuntimeError('数据库路径必须为绝对路径')
    if os.path.exists(a.output):
        raise RuntimeError('输出已存在，禁止覆盖')
    baseline = sqlite3.connect('file:' + a.baseline + '?mode=ro&immutable=1', uri=True)
    manifest = {k: json.loads(v) for k, v in baseline.execute('SELECT key,value FROM manifest')}
    if manifest.get('status') != 'complete':
        raise RuntimeError('历史初始化尚未完成')
    previous = {row[0]: (row[1], row[2], json.loads(row[3])) for row in baseline.execute("SELECT order_id,fingerprint,document_id,metadata FROM orders WHERE state='verified'")}
    if len(previous) != manifest['historical_count'] or any(not v[1] for v in previous.values()):
        raise RuntimeError('历史初始化清单不完整')
    for extra_path in a.completed_backfill:
        extra = sqlite3.connect('file:' + extra_path + '?mode=ro', uri=True)
        extra_info = {k: json.loads(v) for k, v in extra.execute('SELECT key,value FROM manifest')}
        extra_rows = list(extra.execute("SELECT order_id,fingerprint,document_id,metadata FROM orders WHERE state='verified'"))
        extra.close()
        if extra_info.get('status') != 'complete' or extra_info.get('dataset_id') != manifest['dataset_id'] or len(extra_rows) != extra_info.get('historical_count'):
            raise RuntimeError('补导清单未完成或数据集不一致')
        for order_id, fingerprint, document_id, metadata in extra_rows:
            if order_id in previous or not document_id: raise RuntimeError('补导清单存在重复或缺少文档')
            previous[order_id] = (fingerprint, document_id, json.loads(metadata))
    for replacement_path in a.completed_replacements:
        changes=sqlite3.connect('file:'+replacement_path+'?mode=ro',uri=True)
        change_info={k:json.loads(v) for k,v in changes.execute('SELECT key,value FROM run_info')}
        if change_info.get('dataset_id')!=manifest['dataset_id']:raise RuntimeError('替换记录数据集不一致')
        verified=list(changes.execute("SELECT o.order_id,o.fingerprint,r.new_id,o.metadata,o.old_document_id FROM run_orders o JOIN replacements r ON r.order_id=o.order_id WHERE r.phase='verified'"))
        total=changes.execute('SELECT COUNT(*) FROM run_orders').fetchone()[0];changes.close()
        if total!=change_info.get('count') or len(verified)!=total:raise RuntimeError('替换任务尚未全部核验')
        for order_id,fingerprint,document_id,metadata,old_id in verified:
            if order_id not in previous or previous[order_id][1]!=old_id or not document_id:raise RuntimeError('替换记录与已有清单冲突')
            previous[order_id]=(fingerprint,document_id,json.loads(metadata))
    fd = os.open(a.output, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    os.close(fd)
    out = sqlite3.connect(a.output)
    out.executescript("""CREATE TABLE manifest(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE orders(order_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
        content TEXT NOT NULL, metadata TEXT NOT NULL, action TEXT NOT NULL,
        old_document_id TEXT, old_fingerprint TEXT, state TEXT NOT NULL DEFAULT 'pending');""")
    dims = {}; seen = set(); info = None; ended = False; counts = {'new': 0, 'changed': 0, 'unchanged': 0}
    try:
        for line in sys.stdin:
            event = json.loads(line); kind = event.get('type')
            if kind == 'start':
                if info is not None or event.get('database') != 'huanyuimsdb': raise RuntimeError('数据源无效')
                if a.incremental and (not event.get('from') or not event.get('cutoff')):raise RuntimeError('增量水位不完整')
                if not a.incremental and not event.get('source_time'):raise RuntimeError('全量快照时间缺失')
                info = event
            elif kind == 'dimension':
                if info is None or event['name'] in dims: raise RuntimeError('维表重复或源信息缺失')
                dims[event['name']] = event['rows']
            elif kind == 'page':
                if info is None or len(dims) != 5: raise RuntimeError('缺少维表')
                cards = build_medical_cards({'orders': event['orders'], 'medical': event['medical'], 'dimensions': dims})
                if len(cards) != len(event['orders']): raise RuntimeError('卡片数量异常')
                with out:
                    for card in cards:
                        key = card['order_id']
                        if not key or key in seen or not card['content'] or not card['sha256']: raise RuntimeError('重复或无效订单')
                        seen.add(key); old = previous.get(key)
                        action = 'new' if not old else 'unchanged' if old[0] == card['sha256'] and old[2] == card['metadata'] else 'changed'
                        counts[action] += 1
                        if action != 'unchanged':
                            out.execute('INSERT INTO orders(order_id,fingerprint,content,metadata,action,old_document_id,old_fingerprint) VALUES(?,?,?,?,?,?,?)', (key, card['sha256'], card['content'], json.dumps(card['metadata'], ensure_ascii=False), action, old[1] if old else None, old[0] if old else None))
            elif kind == 'end':
                if info is None or event['source_count'] != len(seen) or len(seen) != info['source_count']: raise RuntimeError('源订单数量不一致')
                ended = True
            else: raise RuntimeError('未知数据事件')
        if not ended: raise RuntimeError('数据源未正常结束')
        if not a.incremental:
            missing = set(previous) - seen
            if missing: raise RuntimeError('历史订单在源表缺失：' + str(len(missing)))
        result = {'status':'prepared','dataset_id':manifest['dataset_id'],'source_time':info['cutoff'] if a.incremental else info['source_time'],'source_count':len(seen),'baseline_count':len(previous),'counts':counts,'incremental':a.incremental}
        if a.incremental:result['from']=info['from']
        with out: out.executemany('INSERT INTO manifest VALUES(?,?)', [(k,json.dumps(v,ensure_ascii=False)) for k,v in result.items()])
        print(json.dumps(result, ensure_ascii=False))
    except BaseException:
        out.close(); os.unlink(a.output); raise
    finally:
        baseline.close()
    out.close()


if __name__ == '__main__': main()

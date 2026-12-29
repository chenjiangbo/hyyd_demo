"""Create an immutable, complete source manifest. No target writes."""
import argparse
from datetime import datetime, timezone, timedelta
import re
import json
import os
from pathlib import Path
import subprocess
from medical_document_v2 import build_medical_cards as build_cards
from progress_store import ProgressStore


def created_day(value):
    if not isinstance(value, str):
        raise ValueError('订单创建时间缺失')
    value = value.strip()
    if value.isdigit() and len(value) in (12, 14):
        return datetime.strptime(value, '%Y%m%d%H%M' if len(value) == 12 else '%Y%m%d%H%M%S').date()
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})', value):
        raise ValueError('订单创建时间格式无法识别')
    normalized = value[:-1] + '+0000' if value.endswith('Z') else value[:-3] + value[-2:]
    fmt = '%Y-%m-%dT%H:%M:%S.%f%z' if '.' in normalized else '%Y-%m-%dT%H:%M:%S%z'
    try:
        result = datetime.strptime(normalized, fmt)
    except ValueError as exc:
        raise ValueError('订单创建时间格式无法识别') from exc
    return result.astimezone(timezone(timedelta(hours=8))).date()



def prepare(source, cutoff, dataset, store):
    if source.get('database') != 'huanyuimsdb' or source.get('source_count') != len(source['orders']):
        raise RuntimeError('订单源数量或数据库不一致')
    ids = [x.get('DDBH') for x in source['orders']]
    if len(ids) != len(set(ids)) or any(not isinstance(x, str) or not x.strip() for x in ids):
        raise RuntimeError('订单号缺失或重复')
    historic = []
    for row in source['orders']:
        try:
            if created_day(row.get('xtsj_')) < cutoff:
                historic.append(row)
        except ValueError as exc:
            raise RuntimeError('订单创建时间无法确认，停止初始化：' + str(row.get('DDBH'))) from exc
    source['orders'] = historic
    cards = build_cards(source)
    if len(cards) != len(historic):
        raise RuntimeError('生成的订单数量与历史订单数量不一致')
    orders = [{'order_id': c['order_id'], 'fingerprint': c['sha256'], 'content': c['content'], 'metadata': c['metadata']} for c in cards]
    info = {'dataset_id':dataset,'cutoff_day':cutoff.isoformat(),'source_count':len(ids),'historical_count':len(orders),'source_time':source['source_time'],'status':'prepared'}
    store.create_manifest(info, orders)
    return info


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--dataset-id', required=True)
    parser.add_argument('--cutoff', required=True, help='北京时间日期，截止日当天不包含')
    parser.add_argument('--state-db', required=True)
    parser.add_argument('--ssh-host', required=True)
    args = parser.parse_args()
    cutoff = datetime.strptime(args.cutoff, '%Y-%m-%d').date()
    if not os.path.isabs(args.state_db):
        raise ValueError('状态文件路径必须为绝对路径')
    script = Path(__file__).with_name('prepare_source.js').read_bytes()
    with ProgressStore(args.state_db) as store:
        if store.db.execute('SELECT COUNT(*) FROM manifest').fetchone()[0]:
            raise RuntimeError('初始化清单已存在，禁止覆盖')
        proc = subprocess.Popen(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', args.ssh_host, "tmp=$(mktemp); chmod 600 \"$tmp\"; trap 'rm -f \"$tmp\"' EXIT; docker inspect hyyd_demo-huanyu-backend-1 --format '{{range .Config.Env}}{{println .}}{{end}}' > \"$tmp\"; docker run --rm -i --memory=256m --cpus=0.5 --network container:hyyd_demo-huanyu-backend-1 --env-file \"$tmp\" --entrypoint node huanyu-backend:latest --max-old-space-size=128"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        proc.stdin.write(script.decode('utf-8')); proc.stdin.close()
        dimensions = {}; seen = 0; historical = 0; info = None; ended = False
        try:
            for line in proc.stdout:
                event = json.loads(line); kind = event.get('type')
                if kind == 'start':
                    if info is not None or event.get('database') != 'huanyuimsdb': raise RuntimeError('数据源信息无效')
                    info = {'dataset_id':args.dataset_id, 'cutoff_day':cutoff.isoformat(), 'source_count':event['source_count'], 'historical_count':0, 'source_time':event['source_time'], 'status':'preparing'}
                    store.create_manifest(info, [])
                elif kind == 'dimension':
                    if info is None or event['name'] in dimensions: raise RuntimeError('维表信息重复或无效')
                    dimensions[event['name']] = event['rows']
                elif kind == 'page':
                    if info is None or len(dimensions) != 5: raise RuntimeError('订单分页缺少数据源或维表')
                    rows = event['orders']; seen += len(rows)
                    historic = []
                    for row in rows:
                        try:
                            if created_day(row.get('xtsj_')) < cutoff: historic.append(row)
                        except ValueError as exc:
                            raise RuntimeError('订单创建时间无法确认：' + str(row.get('DDBH'))) from exc
                    data = {'orders':historic, 'medical':event['medical'], 'dimensions':dimensions}
                    cards = build_cards(data)
                    if len(cards) != len(historic): raise RuntimeError('生成订单数量不一致')
                    with store.db:
                        for card in cards:
                            if not card['order_id'] or not card['sha256'] or not card['content']: raise RuntimeError('订单内容无效')
                            store.db.execute('INSERT INTO orders VALUES (?,?,?,?,?,NULL)', (card['order_id'],card['sha256'],card['content'],json.dumps(card['metadata'],ensure_ascii=False),'pending'))
                    historical += len(cards)
                    if seen % 1000 == 0: print('已检查订单', seen, '历史订单', historical, flush=True)
                elif kind == 'end':
                    if info is None or event['source_count'] != seen or seen != info['source_count']: raise RuntimeError('订单分页数量与源数量不一致')
                    ended = True
                else: raise RuntimeError('数据源输出格式无效')
            error = proc.stderr.read(); code = proc.wait(timeout=30)
            if code != 0 or not ended: raise RuntimeError('数据源读取失败：' + error[-1000:])
            with store.db:
                store.db.execute("UPDATE manifest SET value=? WHERE key='historical_count'", (json.dumps(historical),))
                store.db.execute("UPDATE manifest SET value=? WHERE key='status'", (json.dumps('prepared'),))
            print('历史订单清单完成', historical, '源订单', seen, flush=True)
        except Exception:
            proc.kill(); proc.wait()
            if info is not None:
                with store.db: store.db.execute("UPDATE manifest SET value=? WHERE key='status'", (json.dumps('failed'),))
            raise

if __name__ == '__main__': main()

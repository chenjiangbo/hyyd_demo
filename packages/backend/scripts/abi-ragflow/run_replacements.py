"""Apply a prepared replacement snapshot with durable per-order intent."""
import argparse,fcntl,hashlib,json,os,sqlite3,sys
from ragflow_target import RagflowTarget
from ragflow_replacement_target import RagflowReplacementTarget
from replacement_store import ReplacementStore
from replacement_workflow import replace_order

def main():
    p=argparse.ArgumentParser();p.add_argument('--candidates',required=True);p.add_argument('--state-db',required=True);p.add_argument('--test-order-id');a=p.parse_args()
    if not os.path.isabs(a.candidates) or not os.path.isabs(a.state_db):raise ValueError('路径必须为绝对路径')
    candidate=sqlite3.connect('file:'+a.candidates+'?mode=ro',uri=True)
    info={k:json.loads(v) for k,v in candidate.execute('SELECT key,value FROM manifest')}
    if info.get('status')!='prepared' or not info.get('dataset_id'):raise RuntimeError('源快照尚未完成')
    rows=list(candidate.execute("SELECT order_id,fingerprint,content,metadata,old_document_id,old_fingerprint FROM orders WHERE action='changed' ORDER BY order_id"));candidate.close()
    if len(rows)!=info['counts']['changed']:raise RuntimeError('修改清单数量不一致')
    if a.test_order_id:
        rows=[r for r in rows if r[0]==a.test_order_id]
        if len(rows)!=1:raise RuntimeError('测试订单不在修改清单中')
    if any(not row[4] or not row[5] for row in rows):raise RuntimeError('缺少原始文档身份或指纹')
    lock=open(a.state_db+'.lock','a+');fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    try:
        fd=os.open(a.state_db,os.O_CREAT|os.O_RDWR,0o600);os.close(fd)
        db=sqlite3.connect(a.state_db);db.execute('PRAGMA journal_mode=WAL');db.execute('PRAGMA synchronous=FULL')
        db.execute('CREATE TABLE IF NOT EXISTS run_info(key TEXT PRIMARY KEY,value TEXT NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS run_orders(order_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,metadata TEXT NOT NULL,old_document_id TEXT NOT NULL)')
        identity={'dataset_id':info['dataset_id'],'source_time':info['source_time'],'test_order_id':a.test_order_id,'count':len(rows)}
        saved={k:json.loads(v) for k,v in db.execute('SELECT key,value FROM run_info')}
        if not saved:
            with db:
                db.executemany('INSERT INTO run_info VALUES(?,?)',[(k,json.dumps(v,ensure_ascii=False)) for k,v in identity.items()])
                db.executemany('INSERT INTO run_orders VALUES(?,?,?,?)',[(x[0],x[1],x[3],x[4]) for x in rows])
        elif saved!=identity:raise RuntimeError('进度文件与源快照不一致')
        recorded=list(db.execute('SELECT order_id,fingerprint,metadata,old_document_id FROM run_orders ORDER BY order_id'))
        if recorded!=[(x[0],x[1],x[3],x[4]) for x in rows]:raise RuntimeError('持久化清单不一致')
        store=ReplacementStore(db)
        base=os.environ.get('RAGFLOW_API_BASE_URL');key=os.environ.get('RAGFLOW_API_KEY')
        if not base or not key:raise RuntimeError('RAGFlow 配置不完整')
        target=RagflowTarget(base,key,info['dataset_id']);target.prime_index();remote=RagflowReplacementTarget(target)
        for i,row in enumerate(rows):
            order={'order_id':row[0],'fingerprint':row[1],'content':row[2],'metadata':json.loads(row[3]),'old_document_id':row[4],'old_fingerprint':row[5]}
            replace_order(store,remote,order)
            if (i+1)%20==0:print('已更新并核验',i+1,'/',len(rows),flush=True)
        print('已更新并核验',len(rows),'条订单',flush=True);db.close()
    finally:fcntl.flock(lock,fcntl.LOCK_UN);lock.close()

if __name__=='__main__':
    try:main()
    except Exception as e:print('订单更新停止：'+str(e),file=sys.stderr,flush=True);raise SystemExit(1)

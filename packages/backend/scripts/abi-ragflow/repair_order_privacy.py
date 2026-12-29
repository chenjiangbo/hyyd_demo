"""Repair only changed order documents. Durable phases prevent blind repeated writes."""
import argparse,hashlib,json,os,shutil,sqlite3,sys
from progress_store import ProgressStore
from ragflow_target import RagflowTarget


def main():
 p=argparse.ArgumentParser();p.add_argument('--state-db',required=True);p.add_argument('--plan',required=True);p.add_argument('--backup',required=True);args=p.parse_args()
 base=os.environ.get('RAGFLOW_API_BASE_URL');key=os.environ.get('RAGFLOW_API_KEY')
 if not base or not key or not all(os.path.isabs(v) for v in [args.state_db,args.plan,args.backup]):raise RuntimeError('修复配置不完整')
 with open(args.plan,encoding='utf-8') as f:plan=json.load(f)
 changes=plan['changes']
 if plan['errors'] or len({x['order_id'] for x in changes})!=len(changes):raise RuntimeError('修复计划存在异常或重复')
 with ProgressStore(args.state_db) as store:
  m={k:json.loads(v) for k,v in store.db.execute('SELECT key,value FROM manifest')};target=RagflowTarget(base,key,m['dataset_id']);target.prime_index()
  store.db.execute('CREATE TABLE IF NOT EXISTS privacy_repairs(order_id TEXT PRIMARY KEY, old_document_id TEXT NOT NULL, old_sha256 TEXT NOT NULL, new_sha256 TEXT NOT NULL, new_content TEXT NOT NULL, new_document_id TEXT, phase TEXT NOT NULL)');store.db.commit()
  has=store.db.execute('SELECT COUNT(*) FROM privacy_repairs').fetchone()[0]
  if has==0:
   if os.path.exists(args.backup):raise RuntimeError('备份已存在，请核对修复状态')
   checkpoint=store.db.execute('PRAGMA wal_checkpoint(FULL)').fetchone()
   if checkpoint[0]!=0:raise RuntimeError('进度备份检查点失败')
   fd=os.open(args.backup,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
   with open(args.state_db,'rb') as src,os.fdopen(fd,'wb') as dst:shutil.copyfileobj(src,dst);dst.flush();os.fsync(dst.fileno())
   verify=sqlite3.connect(args.backup)
   try:
    if verify.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise RuntimeError('清单备份检查失败')
   finally:verify.close()
   with store.db:
    for x in changes:
     if hashlib.sha256(x['content'].encode('utf-8')).hexdigest()!=x['new_sha256']:raise RuntimeError('修复正文指纹不一致')
     row=store.db.execute('SELECT state,document_id,fingerprint FROM orders WHERE order_id=?',(x['order_id'],)).fetchone()
     if not row or row[0]!=x['state'] or row[1]!=x['document_id'] or row[2]!=x['old_sha256']:raise RuntimeError('原有订单状态变化，停止：'+x['order_id'])
     if x['state']=='pending':
      cur=store.db.execute('UPDATE orders SET fingerprint=?,content=? WHERE order_id=? AND state=? AND fingerprint=?',(x['new_sha256'],x['content'],x['order_id'],'pending',x['old_sha256']))
      if cur.rowcount!=1:raise RuntimeError('待入库订单更新失败')
     elif x['state']=='verified':
      if target.index.get(x['order_id']+'.txt')!=x['document_id']:raise RuntimeError('目标文档不一致：'+x['order_id'])
      store.db.execute('INSERT INTO privacy_repairs VALUES (?,?,?,?,?,?,?)',(x['order_id'],x['document_id'],x['old_sha256'],x['new_sha256'],x['content'],None,'prepared'))
     else:raise RuntimeError('订单处于未确认状态，不能修复：'+x['order_id'])
   print('待入库订单已更新；需修复已入库订单',store.db.execute('SELECT COUNT(*) FROM privacy_repairs').fetchone()[0],flush=True)
  else:
   if has!=sum(x['state']=='verified' for x in changes):raise RuntimeError('修复记录与计划数量不一致')
  while True:
   row=store.db.execute("SELECT order_id,old_document_id,old_sha256,new_sha256,new_content,new_document_id,phase FROM privacy_repairs WHERE phase!='verified' ORDER BY order_id LIMIT 1").fetchone()
   if not row:break
   order,oldid,oldhash,newhash,content,newid,phase=row;name=order+'.txt';found=target.index.get(name)
   def phase_update(newphase,doc=None):
    with store.db:store.db.execute('UPDATE privacy_repairs SET phase=?,new_document_id=? WHERE order_id=?',(newphase,doc,order))
   if phase=='prepared':
    if found!=oldid:raise RuntimeError('待修复文档不一致：'+order)
    target.verify_source(oldid,oldhash);phase_update('deleting')
    target._json('DELETE',target._path(),json={'ids':[oldid]})
    target.index.pop(name,None);phase_update('deleted');phase='deleted';found=None
   if phase=='deleting':
    if found is not None:raise RuntimeError('删除状态不明，停止人工核查：'+order)
    phase_update('deleted');phase='deleted'
   if phase=='uploading':
    if found is None:raise RuntimeError('上传状态不明，停止人工核查：'+order)
    target.verify_source(found,newhash);newid=found;phase_update('uploaded',newid);phase='uploaded'
   if phase=='deleted':
    if found is not None:raise RuntimeError('目标仍有同名文档：'+order)
    phase_update('uploading');newid=target.upload(order,content);phase_update('uploaded',newid);phase='uploaded'
   if not newid or target.index.get(name)!=newid:raise RuntimeError('修复后文档 ID 不一致：'+order)
   target.verify_source(newid,newhash)
   meta=json.loads(store.db.execute('SELECT metadata FROM orders WHERE order_id=?',(order,)).fetchone()[0])
   if phase=='uploaded':
    target.set_metadata(newid,meta);phase_update('parsing',newid);target.parse(newid);phase='parsing'
   if phase!='parsing':raise RuntimeError('修复状态无法识别：'+str(phase))
   target.wait_and_verify(order,newid,content,meta)
   with store.db:
    cur=store.db.execute('UPDATE orders SET fingerprint=?,content=?,document_id=? WHERE order_id=? AND state=\'verified\' AND fingerprint=? AND document_id=?',(newhash,content,newid,order,oldhash,oldid))
    if cur.rowcount!=1:raise RuntimeError('核验后订单进度写入失败：'+order)
    store.db.execute("UPDATE privacy_repairs SET phase='verified',new_document_id=? WHERE order_id=?",(newid,order))
   done=store.db.execute("SELECT COUNT(*) FROM privacy_repairs WHERE phase='verified'").fetchone()[0]
   print('已修复并核验',done,flush=True)
  target.prime_index();expected={o+'.txt':d for o,d in store.db.execute("SELECT order_id,document_id FROM orders WHERE state='verified'")}
  if target.index!=expected:raise RuntimeError('修复后目标数据集与已核验清单不一致')
  print('已入库订单修复完成，目标数量与清单一致',len(expected),flush=True)

if __name__=='__main__':
 try:main()
 except Exception as exc:print('修复停止：'+str(exc),file=sys.stderr,flush=True);raise SystemExit(1)

/* Read one complete, consistent updated_at interval. Run inside backend container. */
const mysql = require('/app/packages/backend/node_modules/mysql2/promise')
const { once } = require('node:events')
async function emit(value) { if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain') }
async function main() {
  const e = process.env
  for (const k of ['REMOTE_DICT_DB_HOST','REMOTE_DICT_DB_PORT','REMOTE_DICT_DB_NAME','REMOTE_DICT_DB_USER','REMOTE_DICT_DB_PASSWORD','REMOTE_DICT_DB_SSL','ABI_SYNC_FROM']) {
    if (!e[k]) throw Error('缺少配置：' + k)
  }
  if (e.REMOTE_DICT_DB_NAME !== 'huanyuimsdb') throw Error('订单数据源不是正式 ABI')
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,3})?$/.test(e.ABI_SYNC_FROM)) throw Error('增量水位格式无效')
  const c = await mysql.createConnection({host:e.REMOTE_DICT_DB_HOST, port:Number(e.REMOTE_DICT_DB_PORT), database:e.REMOTE_DICT_DB_NAME, user:e.REMOTE_DICT_DB_USER, password:e.REMOTE_DICT_DB_PASSWORD, ssl:e.REMOTE_DICT_DB_SSL==='true'?{rejectUnauthorized:true}:undefined, timezone:'+08:00', dateStrings:true, supportBigNumbers:true, bigNumberStrings:true})
  try {
    await c.query("SET SESSION time_zone = '+08:00'")
    await c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    // Take the high-water mark before the snapshot is established. Otherwise
    // a commit between snapshot creation and NOW() could fall below the saved
    // cutoff while being absent from this snapshot.
    const [[clock]] = await c.query('SELECT NOW(3) AS cutoff')
    await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
    const [[check]] = await c.query("SELECT COUNT(*) total, SUM(updated_at IS NULL) missing, SUM(updated_at IS NULL AND (xtsj_ IS NULL OR TRIM(xtsj_) NOT REGEXP '^[0-9]{14}$' OR STR_TO_DATE(TRIM(xtsj_),'%Y%m%d%H%i%s') IS NULL OR DATE_FORMAT(STR_TO_DATE(TRIM(xtsj_),'%Y%m%d%H%i%s'),'%Y%m%d%H%i%s')<>TRIM(xtsj_))) invalid_created FROM HY_FACT_DDCX_NEW")
    if (Number(check.invalid_created)) throw Error('更新时间为空且创建时间无法解析：' + check.invalid_created)
    if (clock.cutoff < e.ABI_SYNC_FROM) throw Error('增量水位晚于数据库当前时间')
    const effective="COALESCE(updated_at, STR_TO_DATE(TRIM(xtsj_), '%Y%m%d%H%i%s'))"
    const [[count]] = await c.query('SELECT COUNT(*) total, COUNT(DISTINCT DDBH) unique_ids, SUM(updated_at IS NULL) using_created FROM HY_FACT_DDCX_NEW WHERE '+effective+' >= ? AND '+effective+' < ?', [e.ABI_SYNC_FROM,clock.cutoff])
    if (Number(count.total)!==Number(count.unique_ids)) throw Error('订单号缺失或重复')
    await emit({type:'start',database:e.REMOTE_DICT_DB_NAME,from:e.ABI_SYNC_FROM,cutoff:clock.cutoff,source_count:Number(count.total),using_created_count:Number(count.using_created || 0),total_missing_updated:Number(check.missing || 0)})
    for(const name of ['f_hy_yywh','f_hy_yy_ks','dim_hy_ys','dim_hy_qd','dim_hy_qd_cp']) {
      const [rows]=await c.query('SELECT * FROM `'+name+'`'); await emit({type:'dimension',name,rows})
    }
    let last=null, seen=0
    for (;;) {
      const [orders]=await c.query('SELECT * FROM HY_FACT_DDCX_NEW WHERE '+effective+' >= ? AND '+effective+' < ?'+(last===null?'':' AND DDBH > ?')+' ORDER BY DDBH LIMIT 100',last===null?[e.ABI_SYNC_FROM,clock.cutoff]:[e.ABI_SYNC_FROM,clock.cutoff,last])
      if (!orders.length) break
      if (orders.some(row=>typeof row.DDBH!=='string'||!row.DDBH.trim())) throw Error('订单号缺失')
      const next=orders[orders.length-1].DDBH
      if (last!==null && next<=last) throw Error('订单分页未前进')
      const [medical]=await c.query('SELECT order_no,medical_description,structured_data,prior_validation,image_count,updated_at FROM HY_TAIKANG_MEDICAL_CASE_DATA WHERE order_no IN (?)',[orders.map(row=>row.DDBH)])
      if(new Set(medical.map(x=>x.order_no)).size!==medical.length) throw Error('病例订单号重复')
      await emit({type:'page',orders,medical}); seen+=orders.length; last=next
      if(seen>Number(count.total)) throw Error('分页数量超过源订单数量')
    }
    if(seen!==Number(count.total)) throw Error('分页数量与源订单数量不一致')
    await c.rollback(); await emit({type:'end',source_count:seen,cutoff:clock.cutoff})
  } finally { await c.end() }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})

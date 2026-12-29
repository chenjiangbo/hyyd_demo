/* Read-only repeatable-read snapshot, output as bounded JSON lines. */
const mysql = require('/app/packages/backend/node_modules/mysql2/promise')
const { once } = require('node:events')
async function emit(value) { if (!process.stdout.write(JSON.stringify(value)+'\n')) await once(process.stdout, 'drain') }
async function main() {
 const e=process.env
 for (const k of ['REMOTE_DICT_DB_HOST','REMOTE_DICT_DB_PORT','REMOTE_DICT_DB_NAME','REMOTE_DICT_DB_USER','REMOTE_DICT_DB_PASSWORD','REMOTE_DICT_DB_SSL']) if (!e[k]) throw Error('缺少数据源配置：'+k)
 if(e.REMOTE_DICT_DB_NAME!=='huanyuimsdb') throw Error('订单数据源不是正式 ABI')
 const c=await mysql.createConnection({host:e.REMOTE_DICT_DB_HOST,port:Number(e.REMOTE_DICT_DB_PORT),database:e.REMOTE_DICT_DB_NAME,user:e.REMOTE_DICT_DB_USER,password:e.REMOTE_DICT_DB_PASSWORD,ssl:e.REMOTE_DICT_DB_SSL==='true'?{rejectUnauthorized:true}:undefined,timezone:'+08:00',dateStrings:true,supportBigNumbers:true,bigNumberStrings:true})
 try {
  await c.query("SET SESSION time_zone = '+08:00'"); await c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ'); await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
  const [[count]]=await c.query('SELECT COUNT(*) total, COUNT(DISTINCT DDBH) unique_ids, NOW() source_time FROM HY_FACT_DDCX_NEW')
  if(Number(count.total)!==Number(count.unique_ids)) throw Error('订单号缺失或重复')
  await emit({type:'start',database:e.REMOTE_DICT_DB_NAME,source_time:count.source_time,source_count:Number(count.total)})
  for(const name of ['f_hy_yywh','f_hy_yy_ks','dim_hy_ys','dim_hy_qd','dim_hy_qd_cp']) {
   const [rows]=await c.query('SELECT * FROM `'+name+'`'); await emit({type:'dimension',name,rows})
  }
  let last=null,seen=0
  for (;;) {
   const [orders]=await c.query('SELECT * FROM HY_FACT_DDCX_NEW'+(last===null?'':' WHERE DDBH > ?')+' ORDER BY DDBH LIMIT 100',last===null?[]:[last])
   if(!orders.length) break
   for(const row of orders) if(typeof row.DDBH!=='string'||!row.DDBH.trim()) throw Error('订单号缺失')
   const next=orders[orders.length-1].DDBH
   if(next===last) throw Error('订单分页未前进')
   const [medical]=await c.query('SELECT order_no,medical_description,structured_data,prior_validation,image_count,updated_at FROM HY_TAIKANG_MEDICAL_CASE_DATA WHERE order_no IN (?)',[orders.map(row=>row.DDBH)])
   if(new Set(medical.map(x=>x.order_no)).size!==medical.length) throw Error('病例订单号重复')
   await emit({type:'page',orders,medical}); seen+=orders.length;last=next
   if(seen>Number(count.total)) throw Error('分页数量超过源订单数量')
  }
  if(seen!==Number(count.total)) throw Error('订单分页数量与总数不一致')
  await c.rollback(); await emit({type:'end',source_count:seen})
 } finally { await c.end() }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})

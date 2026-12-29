"""Configure the existing ABI acceptance agent against production views.

Run on the production host. Original config is saved privately before mutation.
"""
import copy, json, os, subprocess, sys
import requests

AGENT_ID='9d4d5a80c48c47a8ba62eb8c1fe915ca'
DATASET_ID='7d2df75cdd1a4b2b8a4604b578393294'
PROMPT='''你是寰宇医疗服务业务资料查询助手。依据工具返回结果回答，不编造。
订单、疾病、症状、服务经历和病历资料使用订单案例检索。语义相关不等于病例事实相同；只陈述资料记载内容，保留医生的申请、报告、审核等原角色，不据此推断其擅长或诊疗经历。检索结果数量不代表全部业务记录。
订单号精确查询、数量、金额、开票、回款、时间、医生历史指标使用 SQL 工具。保留用户明确的医院、科室、医生、渠道、日期及状态条件；数据库枚举值必须原样使用。统计、排序及计算由 SQL 完成，不能依据有限明细或检索结果自行统计。
只查询下面的视图，不查询原始业务表。数据库：huanyuimsdb。
v_kb_full_order：一行一订单。order_id, order_status, channel_id, channel_name, service_type_id, service_type_name, hospital_id, hospital_name, department_id, department_name, doctor_id, doctor_name, doctor_identity_status, order_amount, order_created_at。order_amount 是订单金额，不是支出。
v_kb_full_order_metrics：一行一订单。上述资源及渠道、order_created_at，eligible_order、cost_low、cost_high、duration_days。eligible_order=1 表示业务确认的已完成统计范围，包含全程门诊服务中、已完成、爽约、爽约(百分比)、无责取消，不等同实际接诊。cost_low 是审批完成的四类医生相关支出及对应退费之和；cost_high 是全部审批完成支出及退费之和；无支出为零，退费按原始金额。duration_days 是订单启动至最后有效陪诊时间的自然日期差，缺失或异常为 NULL。
v_kb_full_doctor_stats：医院、科室、医生、渠道、服务类型和 order_date 分组；completed_order_count、cost_low_sum、cost_high_sum、cost_sample_count、duration_days_sum、duration_sample_count。跨日期或分组平均值为 SUM(分子)/SUM(对应样本数)，禁止平均各组平均值。医生按医院、科室、医生 ID 消歧，样本数须展示；总体统计不等于特定疾病统计。
v_kb_full_expense_detail：expense_id、order_id、expense_type_id、expense_type_name、registered_amount、approval_status、expense_date_raw。审批完成是登记审批状态，不代表实际支付。
v_kb_full_service_detail：service_id、order_id、raw_time、service_time；v_kb_full_service：order_id、service_count、unusable_time_count、latest_service_time。记录数不等于完成次数。
v_kb_full_invoice：invoice_application_id、invoice_application_amount、invoice_no、invoice_status、invoice_date_raw、created_time_raw。一张申请可能关联多单，申请数与申请金额按申请号粒度计算，已开票使用原始状态“已开票”，不能 JOIN 后重复累计。
v_kb_full_invoice_order：order_id、invoice_application_id、related_sjje_raw、receipt_id、received_amount、invoice_status。实际回款取 received_amount；不要用订单金额代替。未确认跨渠道金额分摊时不要推断。
数据不足或查询失败应明确说明。订单案例检索的覆盖范围和 SQL 实时数据范围可能不同，不能把检索结果当全量统计。'''

def main():
    env={}
    raw=subprocess.check_output(['docker','inspect','hyyd_demo-huanyu-backend-1','--format','{{range .Config.Env}}{{println .}}{{end}}'],universal_newlines=True)
    for line in raw.splitlines():
        if '=' in line:
            k,v=line.split('=',1); env[k]=v
    required=['REMOTE_DICT_DB_HOST','REMOTE_DICT_DB_PORT','REMOTE_DICT_DB_NAME','REMOTE_DICT_DB_USER','REMOTE_DICT_DB_PASSWORD']
    if any(not env.get(k) for k in required) or env['REMOTE_DICT_DB_NAME']!='huanyuimsdb': raise RuntimeError('生产数据库配置不完整')
    key=os.environ.get('RAGFLOW_API_KEY'); root=os.environ.get('RAGFLOW_API_BASE_URL')
    if not key or not root: raise RuntimeError('RAGFlow 配置不完整')
    s=requests.Session();s.headers['Authorization']='Bearer '+key;base=root.rstrip('/')+'/api/v1'
    def call(method,path,**kw):
        r=s.request(method,base+path,timeout=90,**kw);r.raise_for_status();j=r.json()
        if j.get('code')!=0: raise RuntimeError('Agent API 返回错误 '+str(j.get('code')))
        return j['data']
    original=call('GET','/agents/'+AGENT_ID); dsl=copy.deepcopy(original['dsl'])
    entries=[(k,v) for k,v in dsl['components'].items() if v.get('obj',{}).get('component_name')=='Agent']
    if len(entries)!=1: raise RuntimeError('Agent 结构与预期不一致')
    node,component=entries[0];par=component['obj']['params'];tools=par['tools']
    retrieval=[x for x in tools if x.get('component_name')=='Retrieval'];sql=[x for x in tools if x.get('component_name')=='ExeSQL']
    if len(retrieval)!=1 or retrieval[0]['params'].get('dataset_ids')!=[DATASET_ID] or len(sql)!=1: raise RuntimeError('Agent 数据集或工具与预期不一致')
    backup='/opt/hyyd-orders-initialization/20261009/agent-before-full-sql.json'
    fd=os.open(backup,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    with os.fdopen(fd,'w',encoding='utf-8') as f: json.dump(original,f,ensure_ascii=False)
    params=sql[0]['params'];params.update({'host':env['REMOTE_DICT_DB_HOST'],'port':int(env['REMOTE_DICT_DB_PORT']),'database':env['REMOTE_DICT_DB_NAME'],'username':env['REMOTE_DICT_DB_USER'],'password':env['REMOTE_DICT_DB_PASSWORD']})
    par['sys_prompt']=PROMPT
    for graph_node in dsl.get('graph',{}).get('nodes',[]):
        if graph_node.get('id')==node: graph_node['data']['form']=copy.deepcopy(par)
    call('PUT','/agents/'+AGENT_ID,json={'dsl':dsl})
    call('POST','/agents/'+AGENT_ID+'/publish',json={})
    live=call('GET','/agents/'+AGENT_ID)['dsl']['components'][node]['obj']['params']
    live_sql=[x for x in live['tools'] if x.get('component_name')=='ExeSQL']
    if len(live_sql)!=1 or live_sql[0]['params'].get('database')!='huanyuimsdb' or live['sys_prompt']!=PROMPT: raise RuntimeError('Agent 配置回读不一致')
    print('现有订单验收 Agent 已连接生产业务视图并完成配置回读')
if __name__=='__main__':
    try: main()
    except Exception as e: print('Agent 配置失败：'+str(e),file=sys.stderr);raise SystemExit(1)

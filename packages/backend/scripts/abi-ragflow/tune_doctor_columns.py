"""Clarify confirmed invoice terminology and limit unsolicited analysis."""
import copy, json, os, sys, requests
AGENT_ID='9d4d5a80c48c47a8ba62eb8c1fe915ca'
ADDITION='''\n医生汇总视图 v_kb_full_doctor_stats 已经筛选 eligible_order=1，该视图没有 eligible_order 列。必须 SUM(completed_order_count) 统计订单数；不得 COUNT(*) 视作订单数，不得引用不存在的 eligible_order；费用和时效使用 SUM(分子)/NULLIF(SUM(相应样本数),0)。仅在 v_kb_full_order_metrics 使用 eligible_order。'''
def main():
    base=os.environ['RAGFLOW_API_BASE_URL'].rstrip('/')+'/api/v1';s=requests.Session();s.headers['Authorization']='Bearer '+os.environ['RAGFLOW_API_KEY']
    def call(method,path,**kw):
        r=s.request(method,base+path,timeout=90,**kw);r.raise_for_status();j=r.json()
        if j.get('code')!=0:raise RuntimeError('Agent API 返回错误 '+str(j.get('code')))
        return j['data']
    old=call('GET','/agents/'+AGENT_ID);dsl=copy.deepcopy(old['dsl']);pairs=[(k,v) for k,v in dsl['components'].items() if v.get('obj',{}).get('component_name')=='Agent']
    if len(pairs)!=1:raise RuntimeError('Agent 结构不一致')
    node,component=pairs[0];par=component['obj']['params'];tools=[x for x in par.get('tools',[]) if x.get('component_name')=='ExeSQL']
    if len(tools)!=1 or tools[0]['params'].get('database')!='huanyuimsdb':raise RuntimeError('生产数据库未正确配置')
    if ADDITION in par['sys_prompt']:raise RuntimeError('补充规则已存在，禁止重复更新')
    backup='/opt/hyyd-orders-initialization/20261009/agent-before-doctor-column-fix.json';fd=os.open(backup,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    with os.fdopen(fd,'w',encoding='utf-8') as f:json.dump(old,f,ensure_ascii=False)
    par['sys_prompt']+=ADDITION
    for item in dsl.get('graph',{}).get('nodes',[]):
        if item.get('id')==node:item['data']['form']=copy.deepcopy(par)
    call('PUT','/agents/'+AGENT_ID,json={'dsl':dsl});call('POST','/agents/'+AGENT_ID+'/publish',json={})
    if ADDITION not in call('GET','/agents/'+AGENT_ID)['dsl']['components'][node]['obj']['params']['sys_prompt']:raise RuntimeError('回读失败')
    print('规则更新并回读成功')
if __name__=='__main__':
    try:main()
    except Exception as e:print('更新失败：'+str(e),file=sys.stderr);raise SystemExit(1)

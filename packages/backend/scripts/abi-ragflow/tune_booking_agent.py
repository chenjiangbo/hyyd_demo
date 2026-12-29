"""Clarify confirmed invoice terminology and limit unsolicited analysis."""
import copy, json, os, sys, requests
AGENT_ID='9d4d5a80c48c47a8ba62eb8c1fe915ca'
ADDITION='''\n关于挂号难度：历史订单数量、已完成状态、医院候诊时长均不能单独证明预约难度或当前号源；如果缺少明确的预约结果和号源依据，只说明现有资料不足，可提供有证据的相关个案，但不要扩展无关的医生专长、费用、年份统计。不同订单中内容相似、日期相近或医生相同，不足以证明是同一患者或同一就诊过程；无明确可靠身份关联时分开叙述。回答应直接满足用户需求，并在证据足够后停止调用工具。'''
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
    backup='/opt/hyyd-orders-initialization/20261009/agent-before-booking-retest.json';fd=os.open(backup,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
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

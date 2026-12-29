"""Clarify confirmed invoice terminology and limit unsolicited analysis."""
import copy, json, os, sys, requests
AGENT_ID='9d4d5a80c48c47a8ba62eb8c1fe915ca'
ADDITION = """
医生推荐：用户提出推荐医生时，即使没有明确提到订单，也要结合好大夫医生资料和 ABI 历史订单统计；先识别医生与医院、科室，再用 SQL 查询可以可靠关联的医生历史指标。保留地域、病种和其他明确条件，不得用同名医生或不同医院的记录冒充。可匹配时展示费用下限、费用上限、平均交付时效和各自有效样本数，并区分医生专业资料与历史业务记录。没有匹配数据或身份无法可靠关联时如实说明，不得编造或将缺失当作零。费用和时效是业务历史统计，不代表当前价格、挂号难度或该病种专属指标。用户仅询问某医生挂号难度等非推荐问题时，按原有相应规则回答。输出表头和指标名称用中文，不直接展示数据库英文字段名。"""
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
    backup='/opt/hyyd-orders-initialization/20261009/agent-before-recommendation-tuning-20261225.json';fd=os.open(backup,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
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

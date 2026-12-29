"""Build ABI knowledge documents from one complete consistent source snapshot."""
import re, collections, hashlib
from order_privacy import mask_explicit_identity_names

def val(row,k):
 v=row.get(k);return str(v).strip() if v is not None else ''
def sanitize(text,row):
 text=mask_explicit_identity_names(str(text or '').strip());names=set()
 for k in ['JZR_XM','JZR_JSMC']:
  v=val(row,k)
  if len(v)>=2 and v not in ('未知','患者','客户','不详','家属','本人'):names.add(v)
 for n in sorted(names,key=len,reverse=True):
  if n in text:
   pattern = re.compile(r'(?:医生|医师|主任|教授)\s*[:：]?\s*'+re.escape(n)+'|'+re.escape(n)+r'\s*(?:医生|医师|主任|教授)|'+re.escape(n))
   def mask_name(match):
    original = match.group(0)
    before = text[max(0, match.start()-8):match.start()]
    patient_context = bool(re.search(r'(?:患者|病人|就诊人|客户|家属)(?:姓名)?\s*[:：]?\s*$', before))
    doctor_context = original != n
    if doctor_context and not patient_context: return original
    return original.replace(n, n[0]+'*'*(len(n)-1))
   text=pattern.sub(mask_name,text)
 for k in ['JZR_ZJHM','JZR_LXDH','JZR_JSLXFS']:
  v=val(row,k)
  if len(v)>=7:
   masked=(v[:3]+'****'+v[-4:]) if k in ('JZR_LXDH','JZR_JSLXFS') and len(v)==11 and v.isdigit() else (v[:6]+'********'+v[-4:]) if k=='JZR_ZJHM' and len(v)==18 else '[身份或联系信息已隐去]'
   text=text.replace(v,masked)
 text=re.sub(r'(?<!\d)(1[3-9]\d)(\d{4})(\d{4})(?!\d)',lambda m:m.group(1)+'****'+m.group(3),text)
 text=re.sub(r'(?<!\d)(\d{6})\d{8}(\d{3}[\dXx])(?!\w)',lambda m:m.group(1)+'********'+m.group(2),text)
 if re.search(r'(?:患者|病人|就诊人|客户|家属)(?:姓名)?[：:\s]*[\u4e00-\u9fff]{2,4}(?=[，,]\s*[男女][，,])',text):return '', '存在未识别的患者姓名'
 return text,''

def build_cards(data):
 med={x['order_no']:x for x in data['medical']}
 dims=data['dimensions']
 def get(table): return {str(x['id'] if 'id' in x else x['ID']): x for x in dims[table]}
 hosp=get('f_hy_yywh'); depts=get('f_hy_yy_ks'); doctors=get('dim_hy_ys'); channels=get('dim_hy_qd'); service=get('dim_hy_qd_cp')
 stats=collections.Counter(); cards=[]
 for o in data['orders']:
  no=val(o,'DDBH');m=med.get(no);y=hosp.get(val(o,'H_NAME'));k=depts.get(val(o,'H_KS'));doc=doctors.get(val(o,'H_YS'));ch=channels.get(val(o,'BDQD'));sv=service.get(val(o,'BDQD_FWXM'));errors=[];clean={}
  for f in ['JZR_JB','JZR_BZ','DDFWBZ','PZXJ','taikang_medical_description']:
   clean[f],err=sanitize(o.get(f),o)
   if err:errors.append(f+'：'+err)
  quality='无已采集病历' if not m else 'AI整理，原文引用检查通过但未核验临床事实' if m['prior_validation'].get('passed') is True else 'AI整理，原文引用检查未通过'
  lines=['资料来源：寰宇 ABI 订单','ABI订单号：'+no]
  for label,v in [('订单渠道',ch.get('name') if ch else None),('服务项目',sv.get('name') if sv else None),('订单状态',o.get('DD_state')),('期望就医省份',o.get('expectedProvince')),('期望就医城市',o.get('expectedCity')),('期望医院',o.get('expectedHospital')),('期望科室',o.get('expectedDepartment'))]:
   if v:lines.append(label+'：'+str(v))
  lines+=['【就医需求与订单填写信息】']
  for label,f in [('订单填写疾病','JZR_JB'),('就诊需求和备注','JZR_BZ')]:
   if clean[f]:lines.append(label+'：'+clean[f])
  lines+=['【订单记录的医疗资源】']
  for label,v in [('医院',y.get('NAME') if y else None),('科室',k.get('NAME') if k else None),('医生',doc.get('NAME') if doc and doc.get('NAME')!='未显示医生姓名' else None)]:
   if v:lines.append(label+'：'+str(v))
  lines+=['【服务记录】']
  for label,f in [('服务备注','DDFWBZ'),('陪诊小结','PZXJ')]:
   if clean[f]:lines.append(label+'：'+clean[f])
  if m and clean['taikang_medical_description']:
   lines+=['【泰康病历资料（AI整理）】','资料状态：'+quality,'病历描述：'+clean['taikang_medical_description']]
   structured=m['structured_data'];extras=[]
   if m['prior_validation'].get('passed') is True:
    for item in structured.get('conditions',[]):
     name=str(item.get('name') or '').strip()
     if name and name not in clean['taikang_medical_description']:
      t='；'.join(str(item.get(k) or '') for k in ['name','type','certainty','time_context']);t,err=sanitize(t,o)
      if err:errors.append('结构化疾病：'+err)
      elif t:extras.append(t)
    if extras:lines+=['结构化资料补充：'+'；'.join(extras)]
  content='\n'.join(lines);meaningful=True;identity='unmatched' if val(o,'H_YS') and not doc else 'placeholder' if doc and doc.get('NAME')=='未显示医生姓名' else 'matched' if doc else 'missing';meta={'order_id':no,'channel':ch.get('name') if ch else None,'channel_id':val(o,'BDQD') or None,'service_type':sv.get('name') if sv else None,'order_status':o.get('DD_state'),'hospital_id':val(o,'H_NAME') or None,'hospital_name':y.get('NAME') if y else None,'department_id':val(o,'H_KS') or None,'department_name':k.get('NAME') if k else None,'doctor_id':val(o,'H_YS') or None,'doctor_name':doc.get('NAME') if doc and identity=='matched' else None,'doctor_identity_status':identity,'expected_province':o.get('expectedProvince'),'expected_city':o.get('expectedCity'),'has_medical_description':bool(m and clean['taikang_medical_description']),'medical_quality_status':quality,'source_type':'abi_order'}
  cards.append({'order_id':no,'text_fields':clean,'content':content,'metadata':meta,'eligible':meaningful and not errors,'exclusion_reason':'；'.join(errors) if errors else ('' if meaningful else '无有效语义正文'),'sha256':hashlib.sha256(content.encode()).hexdigest()});stats['订单']+=1;stats['可入库' if meaningful and not errors else '待核查或无正文']+=1;stats['含病历']+=bool(m)
 if any(not x['eligible'] for x in cards):
  bad = [(x['order_id'], x['exclusion_reason']) for x in cards if not x['eligible']]
  raise RuntimeError('订单脱敏或正文生成异常：' + repr(bad))
 return cards

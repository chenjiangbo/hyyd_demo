"""Order-scoped clinical knowledge text from previously extracted medical JSON."""
import hashlib
import re
from build_cards import build_cards, sanitize


def redact_identity_uncertainty(text):
    """Mask alternate patient/payment names mentioned in identity discrepancies.

    Doctor-only discrepancies do not trigger this rule. Unknown ambiguous identity
    forms fail closed instead of entering the knowledge document unchanged.
    """
    if not re.search(r'患者|病人|就诊人|客户|家属|交款人|缴款人|姓名', text):
        return text
    def mask_token(match):
        token = match.group(2)
        before = text[max(0, match.start()-12):match.start()]
        if re.search(r'(?:医生|医师|主任|教授|报告医师|审核医师)(?:签名|签字)?(?:为|是|分别为)?\s*[:：]?\s*$', before):
            return match.group(0)
        if re.fullmatch(r'[\u4e00-\u9fff*]{2,6}', token):
            return match.group(1) + token[0] + '*' * (len(token)-1) + match.group(3)
        if re.fullmatch(r'[A-Z][A-Z ]{2,60}', token):
            return match.group(1) + '[姓名已隐藏]' + match.group(3)
        return match.group(0)
    result = re.sub(r"(['‘“])([^'’”]+)(['’”])", mask_token, text)
    result = re.sub(r'((?:患者|病人|就诊人|客户|家属)(?:姓名)?[:：\s]*)([\u4e00-\u9fff]{2,4})(?=[（(，,。；;]|信息|姓名|性别|年龄|$)', lambda m: m.group(1)+m.group(2)[0]+'*'*(len(m.group(2))-1), result)
    return result


def redact_identified_person(text):
    """Mask labelled names and patient names immediately followed by demographics."""
    labelled = r'(?:患者姓名|病人姓名|就诊人姓名|客户姓名|家属姓名|交款人|缴款人|姓名)'
    pattern = re.compile(r'('+labelled+r'(?:显示|记录|名叫|名为|叫|为|是)?[：:\s]*)([\u4e00-\u9fff]{2,4})(?=[，,。；;、（(\s]|信息|性别|年龄|$)')
    def replace(match):
        name=match.group(2)
        if name in ('未注明','不明确','未填写','未记录','未知','不详'): return match.group(0)
        return match.group(1)+name[0]+'*'*(len(name)-1)
    text = pattern.sub(replace,text)
    with_demographics = re.compile(r'((?:患者|病人|就诊人|客户|家属)[：:\s]*)([\u4e00-\u9fff]{2,4})(?=（[男女]|\([男女]|[，,]\s*[男女](?:[，,）)]|$))')
    return with_demographics.sub(replace,text)


def redact_labeled_identity(text):
    """Mask explicitly labelled quoted identities in any imported text field."""
    token = r'([\u4e00-\u9fff*]{2,6}|[A-Z][A-Z ]{2,60})'
    label = r'(?:患者姓名|病人姓名|就诊人姓名|客户姓名|家属姓名|交款人|缴款人|姓名拼音|姓名)'
    pattern = re.compile(r'('+label+r'(?:显示|记录|分别|均|为|是|拼音|姓名|[:：\s]){0,12}[\"\'“‘])'+token+r'([\"\'”’])')
    def replace(m):
        name = m.group(2)
        masked = name[0] + '*' * (len(name)-1) if re.fullmatch(r'[\u4e00-\u9fff*]+', name) else '[姓名已隐藏]'
        return m.group(1) + masked + m.group(3)
    return pattern.sub(replace,text)


def build_medical_cards(data):
    cards = build_cards(data)
    records = {x['order_no']: x for x in data['medical']}
    orders = {x['DDBH']: x for x in data['orders']}
    for card in cards:
        record = records.get(card['order_id'])
        if not record: continue
        structured = record.get('structured_data')
        if not isinstance(structured, dict): raise ValueError('病历结构化资料格式错误：' + card['order_id'])
        row = orders[card['order_id']]
        def clean(value):
            if value is None: return ''
            if not isinstance(value, str): raise ValueError('病历字段类型无效：' + card['order_id'])
            result, error = sanitize(redact_labeled_identity(redact_identified_person(value)), row)
            if error: raise ValueError('病历字段脱敏失败：' + card['order_id'] + ' ' + error)
            return result
        def refs(item):
            references = item.get('evidence', [])
            if not isinstance(references, list): raise ValueError('病历来源格式无效')
            ids = list(dict.fromkeys(clean(x.get('image_id')) for x in references if isinstance(x,dict) and x.get('image_id')))
            return '；图片来源：' + '、'.join(ids) if ids else ''
        def resources(items):
            out=[]
            for value in items:
                role=clean(value.get('role')) or '病历未注明角色'
                out.append('、'.join(x for x in [clean(value.get('type')),clean(value.get('name')),role] if x))
            return '；'.join(out)
        sections=[]
        conditions=structured.get('conditions'); events=structured.get('medical_events'); people=structured.get('medical_resources'); sources=structured.get('source_documents'); uncertainties=structured.get('uncertain_items')
        if not all(isinstance(v,list) for v in (conditions,events,people,sources,uncertainties)): raise ValueError('病历结构字段缺失：'+card['order_id'])
        if conditions:
            sections.append('【病历中的疾病、症状和检查发现】')
            for item in conditions:
                values=[clean(item.get(k)) for k in ('name','type','certainty','time_context','detail')]
                sections.append('；'.join(v for v in values if v)+refs(item))
        if events:
            sections.append('【病历中的检查、治疗和就诊记录】')
            for item in events:
                parts=[clean(item.get(k)) for k in ('date','type','description')]
                related=item.get('related_conditions',[]); linked=item.get('related_resources',[])
                if not isinstance(related,list) or not isinstance(linked,list): raise ValueError('病历事件关联格式错误')
                names=[clean(x.get('name')) for x in related if isinstance(x,dict)]
                if names: parts.append('相关病情：'+'、'.join(names))
                if linked: parts.append('相关医疗资源：'+resources(linked))
                sections.append('；'.join(x for x in parts if x)+refs(item))
        if people:
            sections.append('【病历中提及的医院、科室和人员】')
            for item in people: sections.append(resources([item])+refs(item))
        if uncertainties:
            sections.append('【病历信息需注意的原文差异】')
            for item in uncertainties:
                description = item.get('description')
                if not isinstance(description, str): raise ValueError('病历不确定项格式无效')
                sections.append(clean(redact_identity_uncertainty(description))+refs(item))
        if sources:
            sections.append('【病历资料来源】')
            for item in sources:
                sections.append('；'.join(x for x in [clean(item.get('document_type')),clean(item.get('document_date')),('图片：'+clean(item.get('image_id'))) if item.get('image_id') else ''] if x))
        # The source JSON and the readable description remain distinct: do not treat
        # the legacy citation checker as a reason to omit structured facts.
        base='\n'.join(redact_labeled_identity(redact_identified_person(line)) for line in card['content'].split('\n') if not line.startswith('结构化资料补充：'))
        card['content']=base+'\n'+'\n'.join(sections)
        card['sha256']=hashlib.sha256(card['content'].encode('utf-8')).hexdigest()
    return cards

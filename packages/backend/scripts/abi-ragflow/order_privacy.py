"""Conservative redaction of explicitly labelled customers, patients and family."""
import re

# Explicit punctuation prevents ordinary phrases such as “客户离院” being treated as names.
LABELLED_NAME = re.compile(
    r'(?P<label>(?:患者姓名|病人姓名|就诊人姓名|客户姓名|家属姓名|联系人姓名|陪诊人姓名|就诊者姓名|患者|病人|就诊人|就诊者|客户|家属|联系人|交款人|缴款人|姓名)\s*[:：]\s*)'
    r'(?P<name>[\u4e00-\u9fff]{2,4})(?=[，,。；;、\s（(]|$)'
)
DOCTOR_CONTEXT = re.compile(r'(?:医生|医师|专家|主任|教授|大夫|主治|术者|审核医师|报告医师)\s*$')
NON_NAMES = frozenset(('未填写','未提供','未登记','不详','未知','无名氏','未注明','不明确','无信息','无姓名','未留','无','未填'))

def mask_explicit_identity_names(text):
    if not isinstance(text, str): raise ValueError('订单文本类型无效')
    def replace(match):
        prefix = text[max(0, match.start()-16):match.start()]
        name = match.group('name')
        if DOCTOR_CONTEXT.search(prefix) or name in NON_NAMES:
            return match.group(0)
        return match.group('label') + name[0] + '*' * (len(name)-1)
    return LABELLED_NAME.sub(replace, text)

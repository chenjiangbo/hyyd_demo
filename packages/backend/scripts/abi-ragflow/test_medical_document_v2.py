import unittest
from medical_document_v2 import build_medical_cards

class MedicalDocumentTests(unittest.TestCase):
 def test_structured_events_and_roles_survive_legacy_failure(self):
  evidence=[{'image_id':'image-1','quote':'原文'}]
  data={'orders':[{'DDBH':'A','JZR_XM':'张三','taikang_medical_description':'患者张三进行检查'}], 'medical':[{'order_no':'A','prior_validation':{'passed':False},'structured_data':{'conditions':[{'name':'乳腺肿瘤','type':'疾病','certainty':'疑似','time_context':'本次','detail':'待检查','evidence':evidence}], 'medical_events':[{'date':'2026-01-01','type':'检查','description':'影像检查','related_conditions':[{'name':'乳腺肿瘤','evidence':evidence}],'related_resources':[],'evidence':evidence}], 'medical_resources':[{'type':'医生','name':'李四','role':'审核医师','evidence':evidence}], 'source_documents':[{'image_id':'image-1','document_type':'检查报告','document_date':None}], 'uncertain_items':[]}}], 'dimensions':{k:[] for k in ('f_hy_yywh','f_hy_yy_ks','dim_hy_ys','dim_hy_qd','dim_hy_qd_cp')}}
  content=build_medical_cards(data)[0]['content']
  for value in ('患者张*','乳腺肿瘤；疾病；疑似；本次；待检查','影像检查','李四、审核医师','图片：image-1'):self.assertIn(value,content)
  self.assertNotIn('患者张三',content)
  self.assertNotIn('原文', content.replace('原文引用检查未通过',''))
if __name__=='__main__':unittest.main()

class IdentityDiscrepancyTests(unittest.TestCase):
 def test_other_patient_and_pinyin_masked_doctor_preserved(self):
  from medical_document_v2 import redact_identity_uncertainty
  s="医师签名为'李四'；报告单姓名为'王小明'，与患者张小红（女）不符；封面姓名拼音'WANG XIAO MING'。"
  v=redact_identity_uncertainty(s)
  self.assertIn("医师签名为'李四'",v)
  self.assertNotIn('王小明',v);self.assertNotIn('张小红',v);self.assertNotIn('WANG XIAO MING',v)

class AllFieldIdentityTests(unittest.TestCase):
 def test_explicit_patient_names_in_non_uncertainty_fields(self):
  from medical_document_v2 import redact_identified_person
  self.assertEqual(redact_identified_person('就诊人姓名：王小明，患者李青（女）检查。'), '就诊人姓名：王**，患者李*（女）检查。')
  self.assertEqual(redact_identified_person('医生李青为患者会诊'), '医生李青为患者会诊')
  self.assertEqual(redact_identified_person('患者未记录症状'), '患者未记录症状')

class LabeledIdentityTests(unittest.TestCase):
 def test_labeled_names_are_masked_without_masking_disease_or_doctor(self):
  from medical_document_v2 import redact_labeled_identity
  self.assertEqual(redact_labeled_identity("报告患者姓名为'王小明'，交款人显示为'李四'。"), "报告患者姓名为'王**'，交款人显示为'李*'。")
  self.assertEqual(redact_labeled_identity("医师'张三'诊断'肺癌'。"), "医师'张三'诊断'肺癌'。")

import unittest
from order_privacy import mask_explicit_identity_names

class OrderPrivacyTests(unittest.TestCase):
 def test_mask_customer_family_and_patient(self):
  s='姓名：王小明，就诊人:赵海 家属：陈丽，联系人：欧阳明。'
  self.assertEqual(mask_explicit_identity_names(s),'姓名：王**，就诊人:赵* 家属：陈*，联系人：欧**。')
 def test_doctor_preserved_and_no_ordinary_language_changes(self):
  s='医生姓名：王小明，医师姓名:赵海；客户离院，患者主诉头痛。'
  self.assertEqual(mask_explicit_identity_names(s),s)
 def test_unknown_and_already_masked_are_preserved(self):
  self.assertEqual(mask_explicit_identity_names('姓名：不详，就诊人：王**'), '姓名：不详，就诊人：王**')
if __name__=='__main__':unittest.main()

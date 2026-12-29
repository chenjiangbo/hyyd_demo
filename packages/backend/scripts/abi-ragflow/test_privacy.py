import unittest
from build_cards import sanitize

class PrivacyTests(unittest.TestCase):
 def test_patient_masked_doctor_role_preserved(self):
  row = {'JZR_XM': '张三', 'JZR_JSMC': '', 'JZR_ZJHM': '', 'JZR_LXDH': '', 'JZR_JSLXFS': ''}
  text, error = sanitize('患者张三，医生张三，张三医师会诊。', row)
  self.assertEqual(error, '')
  self.assertEqual(text, '患者张*，医生张三，张三医师会诊。')

if __name__ == '__main__': unittest.main()

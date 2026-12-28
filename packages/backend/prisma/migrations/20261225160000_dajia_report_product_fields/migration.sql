BEGIN;

ALTER TABLE "dajia_pension_rights"
  ADD COLUMN "package_name" VARCHAR(128),
  ADD COLUMN "contract_calculation_items" VARCHAR(255);

UPDATE "dajia_pension_rights" AS r
SET "package_name" = p.package_name,
    "contract_calculation_items" = p.contract_calculation_items
FROM (VALUES
  ('QYCP001001', '重疾绿通-1 次/年', '重疾绿通服务包'),
  ('QYCP001002', '对症预约-1 次/年', '普通门诊绿通 （指定医生）'),
  ('QYCP001003', '预约挂号-1 次/年', '普通门诊绿通 （不指定医生）'),
  ('QYCP001004', '预约挂号-2 次/年', '普通门诊绿通 （不指定医生）'),
  ('QYCP001005', '预约挂号-3 次/年', '普通门诊绿通 （不指定医生）'),
  ('QYCP001006', '陪诊服务-1 次/年', '陪诊服务'),
  ('QYCP001007', '检查加急-1 次/年', '检查加急'),
  ('QYCP002001', '畅医无忧服务包', '普通门诊绿通 （指定医生）,检查加急,远程会诊')
) AS p(package_code, package_name, contract_calculation_items)
WHERE r.package_code = p.package_code;

COMMIT;

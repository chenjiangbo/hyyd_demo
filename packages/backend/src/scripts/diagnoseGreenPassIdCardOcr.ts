import * as dotenv from 'dotenv'
import * as Minio from 'minio'
import { resolve } from 'node:path'
import { createShanghaiPrismaClient } from '../db/shanghaiPrisma.js'
import { getEnv } from '../env.js'
import { closeHuanyuMysqlPushPool } from '../huanyuMysqlPush.js'
import { diagnoseGreenPassIdCardOcr } from '../services/greenPassIdCardOcr.js'

async function main(): Promise<void> {
  const argument = process.argv[2] ?? ''
  const orderId = Number(argument)
  if (process.argv.length !== 3 || !/^\d+$/.test(argument) ||
      !Number.isInteger(orderId) || orderId <= 0 || orderId > 2147483647) {
    console.error('用法：pnpm --filter @huanyu/backend ocr:diagnose-green-pass <内部订单 ID>')
    process.exitCode = 1
    return
  }

  if (process.env.NODE_ENV !== 'production') {
    dotenv.config({ path: resolve(process.cwd(), '.env') })
    dotenv.config({ path: resolve(process.cwd(), '../../.env') })
  }
  const env = getEnv()
  const minio = new Minio.Client({
    endPoint: env.minioHost,
    port: env.minioPort,
    useSSL: false,
    accessKey: env.minioAccessKey,
    secretKey: env.minioSecretKey
  })
  const prisma = createShanghaiPrismaClient()
  try {
    const result = await diagnoseGreenPassIdCardOcr(prisma, minio, orderId)
    console.log(JSON.stringify({ orderId, ...result }, null, 2))
    if (result.status === 'failed') process.exitCode = 1
  } finally {
    await Promise.all([prisma.$disconnect(), closeHuanyuMysqlPushPool()])
  }
}

main().catch(() => {
  console.error('绿通 OCR 只读诊断执行失败，请检查后端配置及连接。')
  process.exitCode = 1
})

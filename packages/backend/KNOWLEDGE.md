# 百炼知识库接入

在百炼北京地域同一业务空间创建业务文档库和 BD 经验库并确认就绪。按根目录 `.env.example` 配置 `BAILIAN_KB_WORKSPACE_ID`、`BAILIAN_KB_API_KEY`、`BAILIAN_KB_DOCS_INDEX_ID`、`BAILIAN_KB_BD_INDEX_ID` 和 `BAILIAN_KB_BASE_URL`（格式 `https://<workspace-id>.cn-beijing.maas.aliyuncs.com`）。模型回答沿用 `DASHSCOPE_API_KEY` 和现有模型配置；分别验证两套凭证的权限。Docker Compose 通过现有生产 env 文件注入这些变量。

员工 API：`POST /api/v1/knowledge/search` 和 `/api/v1/knowledge/ask`；管理后台通过管理员登录使用对应的 `/api/v1/admin/knowledge/` 路径。请求示例：`{"query":"查询内容","scope":"all","topK":5}`，scope 可为 docs、bd、all。

导入单份本地文件前先构建后端。配置 `HYYD_KB_VERIFY_API_URL` 为运行中的寰宇后端地址，`HYYD_KB_VERIFY_EMPLOYEE_CODE` 为有效员工工号。环境变量需已导出，验证查询应能命中该文件；线上 API 地址使用 HTTPS：

```sh
pnpm --filter @huanyu/backend build
pnpm --filter @huanyu/backend knowledge:import docs /path/to/file.md '文件中的独特内容'
```

默认使用百炼 `default` 类目，可用 `BAILIAN_KB_CATEGORY` 指定类目。导入记录保存在运行用户目录下的 `.hyyd-knowledge-import`，可通过 `BAILIAN_KB_IMPORT_STATE_DIR` 指定持久目录。记录包括内容哈希、文件 ID 和任务 ID，用于阻止重复导入；已提交索引任务后中断，可在核对云端状态后使用原命令加 `--resume` 继续查询任务和验证。其他阶段涉及请求结果不确定，需根据记录检查云端状态后处理，不要盲目删除记录重试。同名文件不会覆盖旧文档。

当前没有真实知识库和凭证，尚未完成云端联调；需逐项核验两库命中和隔离、真实问答、新文件导入和命中、错误密钥报错以及 Docker 注入。真实检索响应字段与导入任务状态需以联调结果核验。

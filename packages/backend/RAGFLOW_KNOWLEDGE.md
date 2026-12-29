# 后台知识库问答

管理后台“知识库问答”通过管理员认证后的 `POST /api/v1/admin/knowledge/agent` 调用一个 RAGFlow Agent。后台环境必须显式配置 `RAGFLOW_BASE_URL`、`RAGFLOW_API_KEY`、`RAGFLOW_AGENT_ID`；地址应为后端进程可访问的 RAGFlow 服务根地址，密钥仅配置在服务端。缺失配置时接口报错，不会转到其他模型或知识库。

请求体为 `{ "query": "问题" }`；成功返回 `{ "data": { "answer": "回答", "references": [] } }`。Agent 未正常完成、工具报错或连接失败时不返回成功回答。页面目前每次提问均为独立请求，不保留对话上下文。

接入的 Agent 应在 RAGFlow 中提前完成配置并发布。切换为正式统一 Agent 时更新服务端配置；本页不管理数据集、Agent、初始化或同步，也不会自动执行订单入库。当前生产 200 单 Agent 仅覆盖病例检索，不能代表完整业务问答或 SQL 统计能力。

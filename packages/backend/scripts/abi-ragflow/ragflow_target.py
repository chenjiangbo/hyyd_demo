"""RAGFlow order initialization API. Does not retry uncertain writes."""
import hashlib
import concurrent.futures
import time
import requests

class RagflowTarget:
    def __init__(self, base_url, api_key, dataset_id, timeout=90):
        if not base_url or not api_key or not dataset_id:
            raise ValueError('RAGFlow 配置不完整')
        self.base = base_url.rstrip('/') + '/api/v1'
        self.dataset = dataset_id
        self.timeout = timeout
        self.index = None
        self.session = requests.Session()
        self.session.headers['Authorization'] = 'Bearer ' + api_key

    def _json(self, method, path, **kwargs):
        for attempt in range(3):
            try:
                r = self.session.request(method, self.base + path, timeout=self.timeout, **kwargs)
                r.raise_for_status()
                break
            except requests.RequestException as exc:
                status = exc.response.status_code if exc.response is not None else None
                if method.upper() != 'GET' or attempt == 2 or (status is not None and status < 500):
                    raise
                time.sleep(attempt + 1)
        data = r.json()
        if data.get('code') != 0:
            raise RuntimeError('RAGFlow 接口失败：' + str(data.get('message')))
        return data['data']

    def _path(self, suffix=''):
        return f'/datasets/{self.dataset}/documents{suffix}'

    def prime_index(self):
        # Parallelize read-only listing while preserving duplicate and total checks.
        index = {}
        def page(number):
            for attempt in range(3):
                try:
                    r = requests.get(self.base + self._path(), headers=dict(self.session.headers),
                                     params={'page': number, 'page_size': 100}, timeout=self.timeout)
                    r.raise_for_status(); data = r.json()
                    if data.get('code') != 0: raise RuntimeError('RAGFlow 接口失败：' + str(data.get('message')))
                    return data['data']
                except requests.RequestException as exc:
                    status = exc.response.status_code if exc.response is not None else None
                    if attempt == 2 or (status is not None and status < 500): raise
                    time.sleep(attempt + 1)
        first = page(1)
        total = first.get('total')
        if not isinstance(total, int) or total < 0: raise RuntimeError('文档总数无效')
        pages = max(1, (total + 99) // 100)
        def add(data):
            if data.get('total') != total: raise RuntimeError('读取文档清单期间总数发生变化')
            for doc in data['docs']:
                name = doc.get('name'); doc_id = doc.get('id')
                if not isinstance(name, str) or not name.endswith('.txt') or not doc_id: raise RuntimeError('数据集含无法识别的文档')
                if name in index: raise RuntimeError('目标存在重复文档：' + name)
                index[name] = doc_id
        add(first)
        # Executor.map eagerly submits work; cap queued pages to avoid flooding the server.
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
            for start in range(2, pages + 1, 4):
                for result in executor.map(page, range(start, min(start + 4, pages + 1))): add(result)
                if (start - 2) % 48 == 0: print('indexed target documents:', len(index), flush=True)
        if len(index) != total: raise RuntimeError('目标文档清单数量不一致')
        self.index = index

    def find(self, order_id):
        if self.index is None: raise RuntimeError('目标文档索引未完整核验')
        name = order_id + '.txt'
        expected = self.index.get(name)
        if expected is None: return None
        docs = self._json('GET', self._path(), params={'name': name, 'page': 1, 'page_size': 100})['docs']
        exact = [x for x in docs if x.get('name') == name]
        if len(docs) == 100 or len(exact) != 1 or exact[0].get('id') != expected:
            raise RuntimeError('目标订单索引重复或发生变化：' + order_id)
        return exact[0]

    def upload(self, order_id, content):
        result = self._json('POST', self._path(), files={'file': (order_id + '.txt', content.encode('utf-8'), 'text/plain')})
        doc = result[0] if isinstance(result, list) and len(result) == 1 else result
        if not isinstance(doc, dict) or doc.get('name') != order_id + '.txt' or not doc.get('id'):
            raise RuntimeError('上传结果不完整，需核实后恢复')
        if self.index is None or order_id + '.txt' in self.index: raise RuntimeError('上传后的目标索引状态异常')
        self.index[order_id + '.txt'] = doc['id']
        return doc['id']

    def verify_source(self, document_id, fingerprint):
        r = self.session.get(self.base + self._path('/' + document_id), timeout=self.timeout)
        r.raise_for_status()
        if hashlib.sha256(r.content).hexdigest() != fingerprint:
            raise RuntimeError('目标文档内容与源订单不一致')

    def set_metadata(self, document_id, metadata):
        updates = [{'key': k, 'value': v} for k, v in metadata.items() if v is not None]
        result = self._json('POST', f'/datasets/{self.dataset}/metadata/update', json={'selector': {'document_ids': [document_id]}, 'updates': updates})
        if result.get('matched_docs') != 1 or result.get('updated') != 1:
            raise RuntimeError('订单元数据更新结果异常')

    def parse(self, document_id):
        self._json('POST', self._path('/parse'), json={'document_ids': [document_id]})

    def wait_and_verify(self, order_id, document_id, content, metadata, timeout_seconds=900):
        start = time.monotonic()
        while True:
            doc = self.find(order_id)
            if doc is None or doc.get('id') != document_id:
                raise RuntimeError('目标文档不存在或 ID 不一致')
            progress = doc.get('progress')
            if isinstance(progress, (float, int)) and progress < 0:
                raise RuntimeError('订单文档解析失败')
            if progress == 1:
                break
            if time.monotonic() - start > timeout_seconds:
                raise TimeoutError('订单文档解析超时，状态不明，不重复提交')
            time.sleep(3)
        actual = doc.get('meta_fields') or {}
        if any(str(actual.get(k)) != str(v) for k, v in metadata.items() if v is not None):
            raise RuntimeError('订单元数据核验不一致')
        chunks = self._json('GET', self._path('/' + document_id + '/chunks'), params={'page_size': 100})['chunks']
        normalize = lambda text: text.strip().replace('\r\n', '\n').replace('\r', '\n')
        if len(chunks) != 1 or normalize(chunks[0].get('content', '')) != normalize(content):
            raise RuntimeError('订单切片内容核验不一致')

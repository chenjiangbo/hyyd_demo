"""RAGFlow adapter for replacement_workflow, using existing document APIs."""
import time


class RagflowReplacementTarget:
    def __init__(self,target):
        self.target=target
        if target.index is None:raise RuntimeError('必须先完整核对目标文档清单')
    def _find_exact(self,name):
        return self.target.find(name)
    def find_staging(self,name):
        item=self._find_exact(name)
        return item['id'] if item else None
    def find_original(self,order_id):
        item=self._find_exact(order_id)
        return item['id'] if item else None
    def assert_original(self,order_id,doc_id,old_fingerprint):
        if self.find_original(order_id)!=doc_id: raise RuntimeError('原订单文档不存在或不唯一')
        self.target.verify_source(doc_id,old_fingerprint)
    def upload_staging(self,name,content):return self.target.upload(name,content)
    def verify_source(self,doc_id,fingerprint):self.target.verify_source(doc_id,fingerprint)
    def disable_staging(self,name,doc_id):
        if self.find_staging(name)!=doc_id:raise RuntimeError('暂存文档不一致')
        self.target._json('PATCH',self.target._path('/'+doc_id),json={'enabled':0})
    def set_metadata(self,doc_id,metadata):self.target.set_metadata(doc_id,metadata)
    def parse_status(self,name,doc_id):
        d=self._find_exact(name)
        if not d or d.get('id')!=doc_id:raise RuntimeError('暂存文档不一致')
        progress=d.get('progress')
        if progress==1:return 'completed'
        if isinstance(progress,(int,float)) and progress<0:return 'failed'
        state=str(d.get('run') or '').upper()
        if state in ('RUNNING','RUN','PARSING','1'):return 'running'
        if state in ('UNSTART','UNSTARTED','0',''):return 'unstarted'
        return 'unknown'
    def start_parse(self,doc_id):self.target.parse(doc_id)
    def wait_and_verify(self,name,doc_id,content,metadata):self.target.wait_and_verify(name,doc_id,content,metadata)
    def assert_staged(self,name,doc_id,fingerprint,content,metadata):
        d=self._find_exact(name)
        if not d or d.get('id')!=doc_id or d.get('progress')!=1:raise RuntimeError('暂存文档未就绪')
        self.target.verify_source(doc_id,fingerprint)
        actual=d.get('meta_fields') or {}
        if any(str(actual.get(k))!=str(v) for k,v in metadata.items() if v is not None):raise RuntimeError('暂存元数据不一致')
        self.target.wait_and_verify(name,doc_id,content,metadata)
    def delete_original(self,doc_id):
        keys=[k for k,v in self.target.index.items() if v==doc_id]
        if len(keys)!=1:raise RuntimeError('原文档索引不一致')
        self.target._json('DELETE',self.target._path(),json={'ids':[doc_id]})
        del self.target.index[keys[0]]
    def activate_or_verify(self,staging,order_id,doc_id):
        current=self._find_exact(order_id)
        if current:
            if current['id']!=doc_id:raise RuntimeError('订单名称被其他文档占用')
            return
        if self.find_staging(staging)!=doc_id:raise RuntimeError('暂存文档不存在')
        self.target._json('PATCH',self.target._path('/'+doc_id),json={'name':order_id+'.txt','enabled':1})
        del self.target.index[staging+'.txt'];self.target.index[order_id+'.txt']=doc_id
    def verify_final(self,order_id,doc_id,fingerprint,content,metadata):
        if self.find_original(order_id)!=doc_id:raise RuntimeError('最终订单文档不一致')
        self.target.verify_source(doc_id,fingerprint)
        self.target.wait_and_verify(order_id,doc_id,content,metadata)

"""Synthetic end-to-end replacement test in an isolated RAGFlow dataset."""
import json, os, time, uuid, requests

def call(method,path,**kwargs):
    r=s.request(method,base+path,timeout=90,**kwargs); r.raise_for_status(); j=r.json()
    if j.get('code')!=0: raise RuntimeError(path+': '+str(j.get('message')))
    return j.get('data')
def main():
    global base, s
    base=os.environ['RAGFLOW_API_BASE_URL'].rstrip('/')+'/api/v1'
    s=requests.Session(); s.headers['Authorization']='Bearer '+os.environ['RAGFLOW_API_KEY']
    ds=None
    try:
        x=call('POST','/datasets',json={'name':'abi-replace-test-'+uuid.uuid4().hex,'language':'Chinese','parse_type':1,'parser_id':'one','embedding_model':'text-embedding-v4@hyyd_bailian@Tongyi-Qianwen'})
        ds=x['id']; path='/datasets/'+ds+'/documents'
        def upload(name,content):
            rows=call('POST',path,files={'file':(name,content.encode('utf8'),'text/plain')})
            if len(rows)!=1 or not rows[0].get('id'): raise RuntimeError('upload result invalid')
            return rows[0]['id']
        def parse(doc):
            call('POST',path+'/parse',json={'document_ids':[doc]})
            for _ in range(120):
                d=call('GET',path,params={'id':doc,'page_size':100})['docs']
                found=[x for x in d if x['id']==doc]
                if len(found)!=1: raise RuntimeError('document lookup failed')
                progress=found[0].get('progress')
                if progress==1: return
                if isinstance(progress,(float,int)) and progress<0: raise RuntimeError('parse failed')
                time.sleep(2)
            raise RuntimeError('parse timed out')
        def body(doc):
            r=s.get(base+path+'/'+doc,timeout=30);r.raise_for_status();return r.text
        old=upload('synthetic-order.txt','First test document.'); parse(old)
        new=upload('synthetic-staging.txt','Second test document.')
        call('PATCH',path+'/'+new,json={'enabled':0})
        parse(new)
        if body(old)!='First test document.' or body(new)!='Second test document.': raise RuntimeError('source mismatch')
        call('PATCH',path+'/'+old,json={'enabled':0})
        call('DELETE',path,json={'ids':[old]})
        call('PATCH',path+'/'+new,json={'name':'synthetic-order.txt','enabled':1})
        rows=call('GET',path,params={'page':1,'page_size':100})['docs']
        if len(rows)!=1 or rows[0]['id']!=new or rows[0]['name']!='synthetic-order.txt': raise RuntimeError('rename/delete mismatch')
        if body(new)!='Second test document.': raise RuntimeError('replacement source mismatch')
        chunks=call('GET',path+'/'+new+'/chunks',params={'page_size':100})['chunks']
        if len(chunks)!=1 or chunks[0]['content'].strip()!='Second test document.': raise RuntimeError('replacement index mismatch')
        print(json.dumps({'result':'passed','new_document_id':True,'old_deleted':True,'source_and_chunks_verified':True}))
    finally:
        if ds:
            try: call('DELETE','/datasets',json={'ids':[ds]}); print(json.dumps({'temporary_dataset_deleted':True}))
            except Exception as e: print(json.dumps({'temporary_dataset_deleted':False,'dataset_id':ds,'error':str(e)})); raise
if __name__=='__main__': main()

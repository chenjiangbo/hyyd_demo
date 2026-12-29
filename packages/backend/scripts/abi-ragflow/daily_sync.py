"""Daily ABI to RAGFlow sync. A batch is durable until both steps complete."""
import argparse, fcntl, json, os, pathlib, sqlite3, subprocess, sys, time, uuid

HERE = pathlib.Path(__file__).resolve().parent

def save(path, value):
    tmp = path.with_suffix('.tmp')
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(value, f, ensure_ascii=False); f.flush(); os.fsync(f.fileno())
    os.replace(tmp, path)
    fd = os.open(str(path.parent), os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)

def call(args):
    t = time.monotonic()
    print('START', pathlib.Path(args[1]).name, flush=True)
    subprocess.run(args, check=True)
    print('DONE', pathlib.Path(args[1]).name, 'seconds', round(time.monotonic()-t, 1), flush=True)

def paths(state):
    a = ['--baseline', state['baseline']]
    for p in state['backfills']: a += ['--completed-backfill', p]
    for p in state['replacements']: a += ['--completed-replacements', p]
    return a

def candidate_info(path):
    c=sqlite3.connect('file:'+str(path)+'?mode=ro',uri=True)
    try: return {k:json.loads(v) for k,v in c.execute('SELECT key,value FROM manifest')}
    finally: c.close()

def main():
    p=argparse.ArgumentParser(); p.add_argument('--state',required=True); p.add_argument('--source-script',required=True); p.add_argument('--container',required=True); a=p.parse_args()
    state_path=pathlib.Path(a.state)
    if not state_path.is_absolute() or not pathlib.Path(a.source_script).is_absolute(): raise ValueError('路径必须为绝对路径')
    for name in ('RAGFLOW_API_BASE_URL','RAGFLOW_API_KEY'):
        if not os.environ.get(name): raise RuntimeError('缺少配置 '+name)
    with open(str(state_path)+'.lock','a+') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        state=json.loads(state_path.read_text(encoding='utf-8'))
        if state.get('version')!=1 or not state.get('watermark') or not state.get('backfills') or not state.get('replacements'): raise RuntimeError('同步状态不完整')
        if not state.get('active'):
            token=uuid.uuid4().hex
            state['active']={'id':token,'from':state['watermark'],'candidate':str(state_path.parent/('daily-candidate-'+token+'.db')),'new':str(state_path.parent/('daily-new-'+token+'.db')),'changed':str(state_path.parent/('daily-changed-'+token+'.db'))}
            save(state_path,state)
        b=state['active']; candidate=pathlib.Path(b['candidate'])
        if not candidate.exists():
            temporary = pathlib.Path(str(candidate)+'.preparing')
            if temporary.exists(): temporary.unlink()
            args=[sys.executable,str(HERE/'prepare_backfill.py'),*paths(state),'--incremental','--output',str(temporary)]
            start=time.monotonic()
            with open(a.source_script,'rb') as js:
                source=subprocess.Popen(['docker','exec','-i','-e','ABI_SYNC_FROM='+b['from'],a.container,'node','-'],stdin=js,stdout=subprocess.PIPE)
                try: prep=subprocess.run(args,stdin=source.stdout,check=False)
                finally: source.stdout.close()
                src=source.wait()
            if src or prep.returncode: raise RuntimeError('读取增量或生成清单失败')
            info = candidate_info(temporary)
            if info.get('status') != 'prepared' or info.get('from') != b['from']: raise RuntimeError('增量快照无效')
            os.replace(temporary, candidate)
            print('source_and_prepare_seconds',round(time.monotonic()-start,1),flush=True)
        info=candidate_info(candidate)
        if info.get('status')!='prepared' or info.get('from')!=b['from'] or not info.get('source_time'):raise RuntimeError('增量清单不完整')
        counts=info.get('counts')
        if not isinstance(counts,dict) or any(not isinstance(counts.get(k),int) or counts[k]<0 for k in ('new','changed','unchanged')): raise RuntimeError('增量数量无效')
        if counts['new']:
            call([sys.executable,str(HERE/'import_backfill.py'),*paths(state),'--candidates',str(candidate),'--state-db',b['new']])
        if counts['changed']:
            call([sys.executable,str(HERE/'run_replacements.py'),'--candidates',str(candidate),'--state-db',b['changed']])
        if counts['new']: state['backfills'].append(b['new'])
        if counts['changed']: state['replacements'].append(b['changed'])
        state['watermark']=info['source_time'];state['active']=None
        save(state_path,state)
        print('同步完成',json.dumps(info['counts'],ensure_ascii=False),'水位',state['watermark'],flush=True)

if __name__=='__main__':
    try:main()
    except Exception as e: print('每日同步失败:',str(e),file=sys.stderr,flush=True);raise SystemExit(1)

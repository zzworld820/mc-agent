import os,sys,subprocess,signal,time,re,json
from pathlib import Path
project=Path(__file__).resolve().parents[2]
here=project/"training"/"runs"/"mac-session"
os.umask(0o077)
os.chdir(project)
here.mkdir(parents=True,exist_ok=True)
sys.path.insert(0,str(here.parents[1]))
from center import Center, Handler, ThreadingHTTPServer, BASE
root=BASE/'runs'/'center'
from center import RUN_ID
import secrets
if len(sys.argv)!=2 or not RUN_ID.fullmatch(sys.argv[1]):
    raise SystemExit("请提供已暂停的离线训练轮次目录名")
source=sys.argv[1]
if json.loads((root/source/'run.json').read_text())['backend']!='sim':
    raise SystemExit("请使用离线断点")
remaining=(7200-json.loads((root/source/'status.json').read_text())['elapsed'])/3600
if remaining<=0: raise SystemExit("所选训练已经满两小时")
def launch(cmd,**kw):
    hours=remaining if 'sim' in cmd else 2
    return subprocess.Popen(cmd+['--hours',str(hours),'--device','cpu'],**kw)
c=Center(root,launch=launch,game=dict(host='127.0.0.1',port=25576,spectatorSlots=4))
c.exclusive()
with ThreadingHTTPServer(('127.0.0.1',3100),Handler) as server:
    server.center=c
    server.token=secrets.token_urlsafe(24)
    print('http://127.0.0.1:3100  本次口令',server.token,flush=True)
    server.timeout=0.5
    signal.signal(signal.SIGTERM,signal.default_int_handler)
    try:
        for backend,profile in [('fabric','eco'),('sim','normal')]:
            c.control('start',dict(backend=backend,profile=profile,resume=source+'/checkpoint'))
            proc,path=c.proc,c.current
            print(time.ctime(),backend,path,proc.pid,flush=True)
            started=time.time()
            log=BASE/'server/logs/latest.log'
            stream=None
            viewers=set()
            left=None
            while proc.poll() is None:
                server.handle_request()
                if backend!='fabric' or (path/'stop').exists(): continue
                if stream is None and log.exists() and log.stat().st_mtime>started:
                    stream=log.open(errors='replace')
                if stream:
                    for line in stream:
                        match=re.search(r'\[Server thread/INFO\]: (\w+) (joined|left) the game\s*$',line)
                        if not match or match[1]=='MGTrainer': continue
                        if match[2]=='joined':
                            viewers.add(match[1])
                            left=None
                        else:
                            viewers.discard(match[1])
                            if not viewers: left=time.time()
                        print(time.ctime(),'spectators',len(viewers),flush=True)
                if not viewers and (time.time()-(left or started) > (90 if left else 1800)):
                    c.control('pause',dict(id=path.name))
            if stream: stream.close()
            with c.lock: c.refresh()
            print(time.ctime(),proc.returncode,flush=True)
            if proc.returncode or (path/'stop').exists() and (path/'stop').read_text()=='stopped': break
    finally:
        c.shutdown()

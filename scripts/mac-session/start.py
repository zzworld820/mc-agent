import os,sys,subprocess,secrets,signal
from pathlib import Path
project=Path(__file__).resolve().parents[2]
here=project/"training"/"runs"/"mac-session"
os.umask(0o077)
os.chdir(project)
here.mkdir(parents=True,exist_ok=True)
sys.path.insert(0,str(here.parents[1]))
from center import Center, Handler, ThreadingHTTPServer, BASE
def launch(cmd,**kw):
    return subprocess.Popen(cmd+['--hours','2','--device','cpu'],**kw)
c=Center(BASE/'runs'/'center',launch=launch)
c.exclusive()
with ThreadingHTTPServer(('127.0.0.1',3100),Handler) as server:
    server.center=c
    server.token=secrets.token_urlsafe(24)
    print('http://127.0.0.1:3100  本次口令',server.token,flush=True)
    server.timeout=1
    signal.signal(signal.SIGTERM,signal.default_int_handler)
    try:
        c.control('start',dict(backend='sim',profile='normal',resume='new'))
        proc=c.proc
        print(c.current,proc.pid)
        while proc.poll() is None:
            server.handle_request()
    finally:
        c.shutdown()
        print('closed')

"""Run an isolated local ComfyUI release, never connect to a pre-existing service."""
import argparse, json, os, socket, subprocess, sys, tempfile, time, zipfile, tarfile
from pathlib import Path
import requests
from playwright.sync_api import sync_playwright

repo=Path(__file__).resolve().parents[1]
opts=argparse.ArgumentParser(description=__doc__)
opts.add_argument('--core',type=Path,required=True,help='Clean disposable ComfyUI source tree, not an existing installation')
opts.add_argument('--python',type=Path,required=True,help='ComfyUI interpreter with MCP SDK 2.3 for the SDK probe')
opts.add_argument('--frontend',type=Path,required=True,help='Unpacked frontend static directory')
opts.add_argument('--version',required=True,help='Frontend release label for reporting')
args=opts.parse_args()
core=args.core.resolve(strict=True)
front=args.frontend.resolve(strict=True)
if not __debug__ or (core/'extra_model_paths.yaml').exists() or (core/'user').exists():
    raise SystemExit('Assertions and a fresh, disposable ComfyUI tree are required.')
if not (core/'main.py').exists() or not (front/'index.html').exists():
    raise SystemExit('Missing main.py or frontend index.html')
fixture=tempfile.TemporaryDirectory(prefix='canvas-v2-live-')
test=Path(fixture.name)
for d in ['custom_nodes','user','input','output','temp','models','home']: (test/d).mkdir()
version=json.loads((repo/'package.json').read_bytes())['version']
with zipfile.ZipFile(repo/f'dist/ComfyUI-DSH-Canvas-{version}.zip') as z:
    z.extractall(test/'custom_nodes')
with tarfile.open(repo/f'dist/dsh-comfyui-canvas-control-{version}.tgz') as tar:
    tar.extractall(test,filter='data')
client=test/'package'
with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
base=f'http://127.0.0.1:{port}'
env={**os.environ,'PYTHONUTF8':'1','PYTHONDONTWRITEBYTECODE':'1','USERPROFILE':str(test/'home'),'HOME':str(test/'home'),'HF_HOME':str(test/'home/hf'),'HF_HUB_OFFLINE':'1','TORCH_HOME':str(test/'home/torch'),'XDG_CACHE_HOME':str(test/'home/cache'),'DSH_BRIDGE_TOKEN':'','COMFYUI_BRIDGE_TOKEN':'','NO_PROXY':'127.0.0.1,localhost','COMFYUI_BASE_URL':base,'COMFYUI_URL':base}
cmd=[str(args.python.resolve(strict=True)),'-B',str(core/'main.py'),'--cpu','--listen','127.0.0.1','--port',str(port),'--disable-auto-launch','--offline','--base-directory',str(test),'--user-directory',str(test/'user'),'--front-end-root',str(front),'--disable-all-custom-nodes','--whitelist-custom-nodes','ComfyUI-DSH-Canvas','--database-url','sqlite:///:memory:']
out=(test/'comfy.log').open('w',encoding='utf-8'); proc=subprocess.Popen(cmd,cwd=core,env=env,stdout=out,stderr=subprocess.STDOUT)
session=requests.Session();session.trust_env=False
def get(p):
    r=session.get(base+p,timeout=6);r.raise_for_status();return r.json()
def post(p,data):
    r=session.post(base+p,json=data,headers={'Accept':'application/json, text/event-stream'},timeout=35);r.raise_for_status();return r.json()
def wait(f,limit=35):
    until=time.monotonic()+limit
    while time.monotonic()<until:
        if proc.poll() is not None:raise RuntimeError('ComfyUI failed: '+str(proc.returncode))
        try:
            v=f()
            if v:return v
        except requests.exceptions.ConnectionError:pass
        time.sleep(.3)
    raise RuntimeError('Timed out waiting for '+repr(f))
def rpc(method,**kw):
    msg=post('/dsh-bridge/mcp',dict(jsonrpc='2.0',id=1,method=method,params=kw))
    if 'error' in msg:raise RuntimeError(msg)
    return msg['result']
def tool(name,**a):
    msg=rpc('tools/call',name='comfyui_'+name,arguments=a)
    if msg.get('isError'):raise RuntimeError(msg)
    return json.loads(msg['content'][0]['text'])
try:
    stats=wait(lambda:get('/system_stats'),90);assert stats['system']['comfyui_version']=='0.49.0';print('CORE',stats['system']['comfyui_version'],'FRONT',args.version,flush=True)
    print('extensions',[x for x in get('/extensions') if 'DSH' in x]);info=get('/dsh-bridge/info'); assert info['protocol']==2 and not info['clients'],info
    print('INIT',rpc('initialize',protocolVersion='2025-11-25',clientInfo={'name':'smoke','version':'1'},capabilities={})['protocolVersion']);assert len(rpc('tools/list')['tools'])==34
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking','--disable-extensions','--no-first-run','--disable-sync'])
        context=browser.new_context(viewport={'width':1440,'height':900})
        # --offline applies the server's same-origin CSP. Sync RPC must not intercept the browser's own requests.
        page=context.new_page();page.on('pageerror',lambda err:print('PAGE ERROR',str(err)[:300]))
        page.on('console',lambda m:print('CONSOLE',m.text[:220]) if 'DSH' in m.text else None)
        page.goto(base+'/', wait_until='domcontentloaded',timeout=50000)
        cid=wait(lambda:(get('/dsh-bridge/clients')['clients'] or [{}])[0].get('clientId'),35)
        print('CLIENT',cid,flush=True)
        print('APP',page.evaluate('()=>({lite:!!window.LiteGraph,graph:!!window.comfyAPI.app.app.graph, count:window.comfyAPI.app.app.graph?.nodes?.length})'))
        print('INSPECT',str(tool('inspect_canvas',targetClientId=cid))[:270],flush=True)
        print('CLEAR',tool('clear',confirm=True,targetClientId=cid))
        added=tool('add_node',**{'class':'EmptyImage'},targetClientId=cid);print('ADD',added)
        nid=int(page.evaluate('()=>window.comfyAPI.app.app.graph.nodes[0].id'))
        print('RENAME',tool('rename_node',nodeId=nid,title='画布直连验收',targetClientId=cid))
        print('SET',tool('set_param',nodeId=nid,key='width',value=64,targetClientId=cid))
        tool('set_param',nodeId=nid,key='height',value=64,targetClientId=cid)
        tool('add_node',**{'class':'SaveImage','pos':[550,130]},targetClientId=cid)
        sink=int(page.evaluate('()=>window.comfyAPI.app.app.graph.nodes[1].id'))
        print('CONNECT',tool('connect',srcId=nid,srcSlot=0,dstId=sink,dstSlot=0,targetClientId=cid))
        print('SNAPSHOT',tool('save_workflow_snapshot',path='workflows/qa/control.json',targetClientId=cid))
        saved=test/'user/default/workflows/qa/control.json';data=json.loads(saved.read_text(encoding='utf-8'));assert data['nodes'][0]['title']=='画布直连验收' and len(data['links'])==1
        graph=tool('read_workflow',targetClientId=cid)['workflow'];assert graph['nodes'][0]['title']=='画布直连验收' and len(graph['nodes'])==2, str(graph)[:300]
        subprocess.run(['node',str(repo/'test/verify-host.mjs'),str(client),'--smoke-read',base,cid,'画布直连验收'],check=True,timeout=45,cwd=test,env=env)
        result=tool('run',targetClientId=cid);print('RUN',result,flush=True)
        completed=wait(lambda:(x if (x:=tool('get_outputs',promptId=result['promptId']))['ready'] else None),20)
        print('OUTPUT',str(completed)[:350]);png=list((test/'output').glob('*.png'));assert len(png)==1
        from PIL import Image
        assert Image.open(png[0]).size==(64,64)
        endpoint=(completed.get('outputs') or completed.get('files'))[0]['url'];assert session.get(base+endpoint,timeout=5).content==png[0].read_bytes()
        text='\n'.join(json.dumps(dict(jsonrpc='2.0',id=i+1,method=m,params=p)) for i,(m,p) in enumerate([('initialize',dict(protocolVersion='2025-11-25',capabilities={},clientInfo=dict(name='test',version='1'))),('tools/list',{}),('tools/call',{'name':'comfyui_read_workflow','arguments':{'targetClientId':cid}})]))+'\n'
        node=subprocess.run(['node',str(client/'mcp/server.mjs')],input=text,capture_output=True,encoding='utf-8',timeout=40,cwd=test,env=env)
        print('NODE',node.returncode,len(node.stdout),node.stderr[:800]);node.check_returncode()
        replies=[json.loads(x)['result'] for x in node.stdout.splitlines()];assert len(replies[1]['tools'])==36 and '画布直连验收' in str(replies[2]),str(replies[2])[:300]
        page.reload(wait_until='domcontentloaded');cid2=wait(lambda:next((c['clientId'] for c in get('/dsh-bridge/clients')['clients'] if c['clientId']!=cid),None))
        print('OPEN',str(tool('open_workflow',path='workflows/qa/control.json',targetClientId=cid2))[:240]); assert page.evaluate('()=>window.comfyAPI.app.app.graph.nodes[0].title')=='画布直连验收'
        print('REOPENED',str(tool('inspect_canvas',targetClientId=cid2))[:180])
        assert rpc('tools/call',name='comfyui_run',arguments={}).get('isError') is True
        assert len(get('/history'))==1
        sdk=subprocess.run([cmd[0],'-B',str(repo/'test/sdk-probe.py'),base,str(client/'mcp/server.mjs')],capture_output=True,encoding='utf-8',timeout=70,cwd=test,env=env)
        print('SDK',sdk.returncode,sdk.stdout[-500:],sdk.stderr[-1200:]);sdk.check_returncode()
        browser.close()
finally:
    if proc.poll() is None and os.name == 'nt':
        # A venv redirector can spawn a second python.exe holding the log open.
        # Stop only the test's own child tree, never a listener chosen by port.
        subprocess.run(['taskkill.exe','/PID',str(proc.pid),'/T','/F'],stdout=subprocess.DEVNULL,timeout=12)
    if proc.poll() is None:proc.terminate()
    try:proc.wait(timeout=12)
    except subprocess.TimeoutExpired:proc.kill();proc.wait()
    out.close()
    if sys.exc_info()[0] is not None:
        print((test/'comfy.log').read_text(encoding='utf8',errors='replace')[-1200:],file=sys.stderr)
    session.close()
    deadline=time.monotonic()+12
    while True:
        try:
            fixture.cleanup()
            break
        except PermissionError:
            if time.monotonic() >= deadline:raise
            time.sleep(0.1)
    assert not test.exists()
print('PASS HTTP + stdio + saved graph + 64x64 actual execution + teardown',flush=True)

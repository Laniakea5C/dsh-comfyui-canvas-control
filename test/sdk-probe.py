import asyncio, sys, json
from mcp import Client, StdioServerParameters

async def smoke():
    for server,n in [(sys.argv[1]+'/dsh-bridge/mcp',34),(StdioServerParameters(command='node',args=[sys.argv[2]],env={'COMFYUI_BASE_URL':sys.argv[1]}),36)]:
        async with Client(server,read_timeout_seconds=15,cache=None) as c:
            tools=await c.list_tools()
            assert len(tools.tools)==n
            r=await c.call_tool('comfyui_clients',{})
            assert not r.is_error and json.loads(r.content[0].text)['count']>=1
            print('SDK PASS',n,flush=True)
asyncio.run(smoke())

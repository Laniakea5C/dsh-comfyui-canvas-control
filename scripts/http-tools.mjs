#!/usr/bin/env node
/**
 * Generate/verify tools.json for the ComfyUI-side HTTP MCP endpoint.
 *
 * Source of truth: `node mcp/server.mjs` tools/list (stdio JSON-RPC).
 * Excludes comfyui_raw_command and comfyui_attach_file from the 36 stdio
 * tools; project the remaining schemas onto the HTTP capabilities in
 * comfyui-bridge/ComfyUI-DSH-Canvas/tools.json.
 *
 * Usage: node scripts/http-tools.mjs [--check]
 *   no flag   -> write tools.json (atomic replace)
 *   --check   -> exit 1 if the file is missing or differs from fresh output
 */
import { spawn } from 'node:child_process'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const SERVER = resolve(ROOT, 'mcp', 'server.mjs')
const OUTPUT = resolve(ROOT, 'comfyui-bridge', 'ComfyUI-DSH-Canvas', 'tools.json')
const VERSION = JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')).version
const EXCLUDED = new Set(['comfyui_raw_command', 'comfyui_attach_file'])

function collectTools() {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`server.mjs exit ${code}: ${stderr}`))
      const lines = stdout.split(/\r?\n/).filter(Boolean)
      let tools = null
      for (const line of lines) {
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message?.id === 2 && Array.isArray(message.result?.tools)) tools = message.result.tools
      }
      if (!tools) return reject(new Error(`no tools/list response: ${stdout.slice(0, 400)}`))
      resolvePromise(tools)
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'http-tools-generator', version: VERSION } } })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
    child.stdin.end()
  })
}

async function main() {
  const tools = (await collectTools()).filter((tool) => !EXCLUDED.has(tool.name))
  if (tools.length !== 34) throw new Error(`expected 34 tools, got ${tools.length}`)
  for (const tool of tools) {
    if (tool.name === 'comfyui_get_outputs') {
      tool.description = 'Read ComfyUI history by promptId. Returns metadata and relative /view links only; no file download.'
      tool.inputSchema.properties = { promptId: tool.inputSchema.properties.promptId }
    } else if (tool.name === 'comfyui_doctor') {
      tool.description = 'Check the loaded node version and live canvas pages.'
    } else if (tool.name === 'comfyui_clients') {
      tool.inputSchema.properties = {}
      tool.description = 'List active canvas pages. Use clientId as targetClientId when several are open.'
    } else if (!tool.inputSchema.properties.targetClientId) throw new Error('Missing targetClientId: ' + tool.name)
  }
  const document = {
    version: VERSION,
    generatedFrom: 'mcp/server.mjs tools/list',
    excluded: [...EXCLUDED],
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }
  const content = `${JSON.stringify(document, null, 2)}\n`
  const check = process.argv.includes('--check')
  let current = null
  try { current = await readFile(OUTPUT, 'utf8') } catch { current = null }
  if (check) {
    if (current?.replaceAll('\r\n', '\n') !== content) {
      console.error(`tools.json is stale or missing: ${OUTPUT}`)
      process.exit(1)
    }
    console.log(`tools.json OK (${tools.length} tools, version ${VERSION})`)
    return
  }
  const tmp = `${OUTPUT}.tmp`
  await writeFile(tmp, content, 'utf8')
  await rename(tmp, OUTPUT)
  console.log(`wrote ${OUTPUT} (${tools.length} tools, version ${VERSION})`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})

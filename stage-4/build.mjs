// The dashboard ships as one offline asset. Compile the inline script and
// check DOM references before emitting the file used by the runtime image.
import { Script } from 'node:vm'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const html = readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8')
const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
assert.equal(ids.length, new Set(ids).size, 'duplicate element id')
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
assert.equal(scripts.length, 1)
const source = scripts[0][1]
new Script(source, {filename:'dashboard.js'})
for (const [,id] of source.matchAll(/byId\('([^']+)'\)/g)) {
  assert(ids.includes(id), 'missing element ' + id)
}
assert(!/\b(?:src|href)=["'](?:https?:|\/\/)|@import|url\(https?:/i.test(html))
const output = process.argv[2] || 'dist'
mkdirSync(output, {recursive:true})
const asset = html.replace(/\r\n/g,'\n').replace(/>\n[ \t]*</g,'><')
writeFileSync(join(output, 'dashboard.html'), asset)
console.log('Built dashboard.html', Buffer.byteLength(asset), 'bytes')

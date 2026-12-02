// Checks the local-model logic that needs no Ollama or network:
// npm test
import assert from 'node:assert/strict'
import { tally } from '../src/ollama/api.js'
import { fit, parseSize } from '../src/ollama/library.js'
import { globPattern } from '../src/ollama/tools.js'

const laptop = { ramMB: 15_000, vramMB: 8_151 }
assert.equal(fit(parseSize('5.2GB'), laptop), 'gpu')
assert.equal(fit(parseSize('9GB'), laptop), 'cpu')
assert.equal(fit(parseSize('19GB'), laptop), 'too-big')
assert.equal(fit(parseSize('2GB'), { ramMB: 15_000, vramMB: 0 }), 'cpu')
assert.equal(parseSize('523MB'), 523 * 2 ** 20)
assert.equal(parseSize('nonsense'), 0)

const add = tally()
add({ status: 'pulling manifest' })
add({ status: 'pulling a', digest: 'a', total: 1000, completed: 100 })
add({ status: 'pulling b', digest: 'b', total: 3000 })
assert.deepEqual(add({ status: 'pulling a', digest: 'a', total: 1000, completed: 1000 }), { status: 'pulling a', completed: 1000, total: 4000 })

assert.ok(globPattern('src/**/*.ts').test('src/a/b.ts'))
assert.ok(globPattern('src/**/*.ts').test('src/b.ts'))
assert.ok(!globPattern('src/*.ts').test('src/a/b.ts'))
assert.ok(globPattern('*.{json,md}').test('README.md'))
assert.ok(globPattern('a,b').test('a,b'))

console.log('ok')

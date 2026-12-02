// Checks the local-model logic that needs no Ollama or network:
// npm test
import assert from 'node:assert/strict'
import { tally } from '../src/ollama/api.js'
import { fit, parseSize } from '../src/ollama/library.js'
import { gaveUp } from '../src/ollama/agent.js'
import { globPattern, parseFeed, parseResults } from '../src/ollama/tools.js'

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

assert.ok(gaveUp("I'm sorry, but I don't have access to real-time weather data.", false))
assert.ok(gaveUp('As an AI, I cannot know what day it is.', false))
assert.ok(gaveUp("I can't check that for you.", false))
assert.ok(gaveUp('', true))
assert.ok(!gaveUp("I can't find any errors in store.ts; it looks fine.", true))
assert.ok(!gaveUp("It's 10°C and clear in Grand Rapids.", false))

const page = `<a rel="nofollow" href="https://example.com/a?x=1&amp;y=2" class='result-link'>A &amp; B</a>
  <td class='result-snippet'>First <b>one</b></td>
  <a rel="nofollow" href="https://example.com/b" class='result-link'>B</a>`
assert.deepEqual(parseResults(page), [
  { title: 'A & B', url: 'https://example.com/a?x=1&y=2', snippet: 'First one' },
  { title: 'B', url: 'https://example.com/b', snippet: '' },
])

assert.deepEqual(parseFeed('<rss><item><title>T &amp; U</title><link>https://example.com/t</link><description>About T</description></item></rss>'), [
  { title: 'T & U', url: 'https://example.com/t', snippet: 'About T' },
])

console.log('ok')

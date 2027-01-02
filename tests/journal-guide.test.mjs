import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile, readdir, access} from 'node:fs/promises'
import {createHash} from 'node:crypto'

// Mirrors the two vtt-library.mjs captures reviewed with PWQ 0.7.2.
const images = {
    'browser-journal-contents.png': '665a4cfefe0b9153b010494c1ec60cf55877e67307edcd4e4b9254d4b91c0ad0',
    'mobile-journal-page.png': '97d7715b4781cf942d5ea07b976d1add6ef0ba01157a1ba03791425d4b81e5cb',
}

test('the native journal guide uses the reviewed desktop and phone captures', async () => {
    const guide = await readFile('docs/journals.md','utf8')
    assert.ok((await readFile('README.md','utf8')).includes('](docs/journals.md)'))
    for (const [,target] of guide.matchAll(/\]\(([^)#]+)\)/g)) {
        if (!target.startsWith('https://')) await access('docs/' + target)
    }
    assert.deepEqual((await readdir('docs/images')).filter(name => name.endsWith('.png')).sort(), Object.keys(images))
    for (const [name, hash] of Object.entries(images)) {
        assert.ok(guide.includes('](images/' + name + ')'))
        const bytes = await readFile('docs/images/' + name)
        assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, 'Check and record the new capture for ' + name)
    }
})

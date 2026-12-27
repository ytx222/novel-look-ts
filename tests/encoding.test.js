const assert = require('assert');
const iconv = require('iconv-lite');
const decode = require('../out/file/encoding').default;

suite('Book text decoding', () => {
	test('large books yield to other events and retain multibyte characters across chunk boundaries', async () => {
		const text = ('第一章 测试\n中文正文😀，跨块的字符不能丢失。\n').repeat(24000);
		for (const encoding of ['utf8', 'gb18030', 'utf16le']) {
			const bytes = iconv.encode(text, encoding, { addBOM: true });
			const padded = Buffer.concat([Buffer.from('prefix!'), bytes, Buffer.from('suffix!')]);
			let finished = false;
			const pending = decode(padded.subarray(7, 7 + bytes.length)).then(value => { finished = true; return value; });
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(finished, false, 'large decoding must yield before completing');
			assert.equal(await pending, text, encoding + ' must keep the original text');
		}
	});
});

const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
http.createServer((request, response) => {
	const url = new URL(request.url, 'http://localhost');
	if (url.pathname === '/') {
		const html = fs.readFileSync(path.join(root, 'static/webView.html'), 'utf8')
			.replace(/@\.\//g, '/static/')
			.replace('<head>', '<head><script src="/tests/browser-fixture.js"></script>');
		response.setHeader('Content-Type', 'text/html; charset=utf-8');
		response.end(html);
		return;
	}
	if (!/^\/(static|tests)\/[\w./-]+$/.test(url.pathname) || url.pathname.includes('..')) {
		response.writeHead(404).end();
		return;
	}
	const file = path.join(root, url.pathname);
	fs.readFile(file, (error, data) => {
		if (error) return response.writeHead(404).end();
		response.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : 'text/css');
		response.end(data);
	});
}).listen(4178, '127.0.0.1', () => console.log('Reader layout tests: http://127.0.0.1:4178'));

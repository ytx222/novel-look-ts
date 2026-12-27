import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { Buffer } from 'buffer';
import { setTimeout, clearTimeout } from 'timers';

/** 校验并规范化 WebDAV 根地址；公网地址必须使用 HTTPS。 */
export function validateEndpoint(value: string): URL {
	let url: URL;
	try { url = new URL(value); } catch { throw new Error('WebDAV 地址无效'); }
	const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('WebDAV 请使用 HTTPS 地址');
	if (url.username || url.password || url.search || url.hash) throw new Error('WebDAV 地址不能包含账号、密码、查询参数或片段');
	url.pathname = url.pathname.replace(/\/+$/, '') + '/';
	return url;
}

/** 将同步目录拆成安全的路径片段，拒绝目录穿越和控制字符。 */
export function directoryParts(value: string): string[] {
	const parts = value.split('/').filter(Boolean);
	if (!parts.length || parts.some(part => part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) {
		throw new Error('请填写独立的同步目录，例如 novel-look，不能包含 .. 或反斜杠');
	}
	return parts;
}

/** WebDAV 请求的有限响应信息，不保留响应对象或认证相关内容。 */
export interface DavResponse {
	/** HTTP 状态码。 */
	status: number;
	/** 受大小限制的响应正文。 */
	body: Buffer;
	/** 服务端返回的 ETag，用于索引条件写入。 */
	etag?: string;
}

/** 执行本插件所需最小 WebDAV 操作的客户端。 */
export class WebDavClient {
	/** 已规范化的服务端根地址。 */
	private readonly base: URL;
	/** 插件在根地址下使用的独立目录。 */
	private readonly folder: string[];
	/** 每次请求携带的 Basic Authentication 值。 */
	private readonly authorization: string;
	/** 当前未完成的请求，用于停用时统一取消。 */
	private readonly requests = new Set<http.ClientRequest>();
	/** 是否已停止接受新请求。 */
	private disposed = false;
	/** 两条同步链各自按需创建目录，互不依赖。 */
	private rootInitialized = false;
	private booksInitialized = false;
	private progressInitialized = false;

	/** 创建客户端并校验地址、目录和认证信息。 */
	constructor(endpoint: string, directory: string, username: string, password: string, private timeoutMs = 30000) {
		this.base = validateEndpoint(endpoint);
		this.folder = directoryParts(directory);
		this.authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
	}

	/** 取消当前请求，并使后续请求直接失败。 */
	dispose() {
		this.disposed = true;
		for (const request of this.requests) request.destroy(new Error('CANCELED'));
		this.requests.clear();
	}

	/** 发送单次 WebDAV 请求，限制响应大小并统一处理超时、取消和网络错误。 */
	async request(method: string, resource: string, body?: Uint8Array, headers: Record<string, string> = {}, maxBytes = 5 * 1024 * 1024, baseOnly = false): Promise<DavResponse> {
		if (this.disposed) throw new Error('同步已取消');
		const parts = resource.split('/').filter(Boolean);
		if (parts.some(part => part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) throw new Error('无效的远端资源路径');
		const url = new URL(this.base.toString());
		url.pathname += [...(baseOnly ? [] : this.folder), ...parts].map(encodeURIComponent).join('/');
		if (method === 'MKCOL' || (baseOnly && !resource)) url.pathname = url.pathname.replace(/\/+$/, '') + '/';
		return new Promise((resolve, reject) => {
			let settled = false;
			const fail = (error: NodeJS.ErrnoException) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.requests.delete(req);
				req.destroy();
				// 不显示响应正文、请求对象或 URL，防止服务端回显认证信息。
				const known = ['TIMEOUT', 'CANCELED', 'RESPONSE_TOO_LARGE', 'RESPONSE_INTERRUPTED'];
				const reason = known.includes(error.message) ? error.message : error.code || 'NETWORK_ERROR';
				reject(new Error('WebDAV 请求失败：' + reason));
			};
			const transport = url.protocol === 'https:' ? https : http;
			const req = transport.request(url, {
				method, headers: { Authorization: this.authorization, 'Content-Type': 'application/octet-stream',
					...(body ? { 'Content-Length': String(body.byteLength) } : {}), ...headers },
			}, response => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on('data', (chunk: Buffer) => {
					size += chunk.length;
					if (size > maxBytes) fail(new Error('RESPONSE_TOO_LARGE'));
					else chunks.push(chunk);
				});
				response.on('error', () => fail(new Error('RESPONSE_INTERRUPTED')));
				response.on('end', () => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					this.requests.delete(req);
					resolve({ status: response.statusCode || 0, body: Buffer.concat(chunks), etag: response.headers.etag });
				});
			});
			const timer = setTimeout(() => fail(new Error('TIMEOUT')), this.timeoutMs);
			this.requests.add(req);
			req.on('error', fail);
			if (body) req.write(body);
			req.end();
		});
	}

	/** 校验响应状态码，并把常见服务端错误转换为用户可读信息。 */
	check(response: DavResponse, allowed = [200, 201, 204]) {
		if (allowed.includes(response.status)) return;
		const descriptions: Record<number, string> = {
			401: '认证失败，请检查账号和应用密码', 403: '没有访问权限', 404: '远端文件或目录不存在',
			409: '远端父目录不存在', 412: '远端已被其他设备更新，请重试', 413: '文件超过服务器限制',
			429: '请求过于频繁，请稍后同步', 503: '服务暂时不可用或触发限流，请稍后同步',
		};
		if (response.status >= 300 && response.status < 400) throw new Error('WebDAV 地址发生重定向，请配置最终 HTTPS 地址');
		throw new Error(`WebDAV HTTP ${response.status}：${descriptions[response.status] || '同步请求失败'}`);
	}

	/** Depth:1 列出远端目录的直接子项，只接受位于该目录下的安全名称。 */
	async listDirectory(resource: string): Promise<{ name: string; isDirectory: boolean }[]> {
		const response = await this.request('PROPFIND', resource, undefined, { Depth: '1' });
		if (response.status === 404) return [];
		this.check(response, [207]);
		const parent = new URL(this.base.toString());
		parent.pathname += [...this.folder, ...resource.split('/')].map(encodeURIComponent).join('/') + '/';
		const parentParts = parent.pathname.split('/').filter(Boolean).map(decodeURIComponent);
		const xml = response.body.toString('utf8');
		const result: { name: string; isDirectory: boolean }[] = [];
		const entries = /<(?:[\w-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?response>/gi;
		let entry: RegExpExecArray | null;
		while ((entry = entries.exec(xml))) {
			const href = entry[1].match(/<(?:[\w-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?href>/i)?.[1];
			if (!href) throw new Error('WebDAV 目录响应缺少 href');
			const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
			const value = href.trim().replace(/&(?:amp|lt|gt|quot|apos);/g, entity => entities[entity]);
			let url: URL;
			try { url = new URL(value, parent); } catch { throw new Error('WebDAV 返回了无效的目录路径'); }
			if (url.origin !== parent.origin || url.search || url.hash) throw new Error('WebDAV 返回了目录外的资源');
			let parts: string[];
			try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
			catch { throw new Error('WebDAV 返回了无效的目录路径'); }
			if (!parentParts.every((part, index) => parts[index] === part)) throw new Error('WebDAV 返回了目录外的资源');
			if (parts.length === parentParts.length) continue; // PROPFIND 通常也返回目录自身。
			const name = parts[parentParts.length];
			if (parts.length !== parentParts.length + 1 || !name || name === '.' || name === '..' || /[\/\\\x00-\x1f]/.test(name)) {
				throw new Error('WebDAV 返回了无效的子项名称');
			}
			result.push({ name, isDirectory: /<(?:[\w-]+:)?collection(?:\s[^>]*)?\s*\/>|<(?:[\w-]+:)?collection\b[^>]*>\s*<\/(?:[\w-]+:)?collection>/i.test(entry[1]) });
		}
		return result;
	}

	/** 只读探测服务端根目录、认证和 PROPFIND 能力。 */
	async testConnection() {
		this.check(await this.request('PROPFIND', '', undefined, { Depth: '0' }, 1024 * 1024, true), [200, 207]);
	}

	/** 进度同步只需要配置目录，不创建 books 子目录。 */
	async ensureRootDirectory() {
		if (this.rootInitialized) return;
		for (let i = 1; i <= this.folder.length; i++) {
			this.check(await this.request('MKCOL', this.folder.slice(0, i).join('/'), undefined, {}, undefined, true), [201, 405]);
		}
		this.rootInitialized = true;
	}

	/** 手动上传 TXT 时才创建 books 子目录。 */
	async ensureBooksDirectory() {
		if (this.booksInitialized) return;
		await this.ensureRootDirectory();
		this.check(await this.request('MKCOL', 'books'), [201, 405]);
		this.booksInitialized = true;
	}

	/** 写入阅读进度时才创建 progress 子目录。 */
	async ensureProgressDirectory() {
		if (this.progressInitialized) return;
		await this.ensureRootDirectory();
		this.check(await this.request('MKCOL', 'progress'), [201, 405]);
		this.progressInitialized = true;
	}
}

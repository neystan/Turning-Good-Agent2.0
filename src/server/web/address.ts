// 网页工具的网址规则和地址规则：哪些网址、主机名、IP 不允许访问（阶段文档 A-5 的 5.5）。
import { BlockList, isIP } from "node:net";

/** 判断一个 IP 该不该拦下。真实的规则是 isBlockedAddress；测试时换成在它的基础上放行 127.0.0.1 的版本。 */
export type AddressRule = (address: string) => boolean;

/**
 * 拦下的网段：IANA 特殊用途地址表里不可全局访问的部分，另加组播。
 * 198.18.0.0/15 故意不拦：代理软件的 fake-ip 模式把域名解析到这里，拦掉的话开着这类代理时一个网页都抓不了。
 */
const BLOCKED_IPV4: readonly (readonly [network: string, prefix: number])[] = [
	["127.0.0.0", 8],
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
	["100.64.0.0", 10],
	["169.254.0.0", 16],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["240.0.0.0", 4],
	["224.0.0.0", 4],
];
const BLOCKED_IPV6: readonly (readonly [network: string, prefix: number])[] = [
	["::1", 128],
	["::", 128],
	["fc00::", 7],
	["fe80::", 10],
	["2001:db8::", 32],
	["100::", 64],
	["64:ff9b:1::", 48],
	["ff00::", 8],
];

const blocked = new BlockList();
for (const [network, prefix] of BLOCKED_IPV4) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of BLOCKED_IPV6) blocked.addSubnet(network, prefix, "ipv6");

/**
 * 真实的地址规则：属于上面的网段就拦下，不是 IP 的也拦下。
 * ::ffff: 开头的 IPv4 映射地址（包括 ::ffff:7f00:1 这种写法）由 BlockList 按 IPv4 的规则判断。
 */
export function isBlockedAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 0) return true;
	return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * 按网址规则检查网址，返回去掉 # 后面部分的网址；不允许时抛出中文说明。最初的网址和每次重定向后的网址都要检查。
 * 网址里直接写的 IP 不经过 DNS 解析，在这里按地址规则检查；2130706433、0x7f.1 这类写法 WHATWG URL 已经规范成点分十进制。
 * 主机名末尾的点（localhost.、nas.）先去掉再判断，它们和不带点的写法指的是同一个主机。
 */
export function checkUrl(text: string, isBlocked: AddressRule): URL {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new Error("网址无效");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只允许 http 和 https 网址");
	if (url.username !== "" || url.password !== "") throw new Error("网址里不能带用户名和密码");
	const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
	if (isIP(host) !== 0) {
		if (isBlocked(host)) throw new Error(`不允许访问内网地址 ${host}`);
	} else {
		const name = host.endsWith(".") ? host.slice(0, -1) : host;
		if (name === "localhost" || name.endsWith(".localhost")) throw new Error("不允许访问本机");
		if (!name.includes(".")) throw new Error("不允许访问内网主机名");
	}
	url.hash = "";
	return url;
}

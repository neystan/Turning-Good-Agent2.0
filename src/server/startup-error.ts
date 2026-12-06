/**
 * 预料之中的启动失败：数据目录被另一个后端占用、models.json 有问题等。
 * message 是写给开发者看的完整说明，不含令牌和密钥；tga serve 只打印它，不打印调用栈。其他异常按程序错误处理。
 */
export class StartupError extends Error {
	name = "StartupError";
}

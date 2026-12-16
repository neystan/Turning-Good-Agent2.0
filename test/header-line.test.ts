// 编号和 requestId 的写法（src/server/header-line.ts）。期望值都写成字面的字符串：后端重启以后靠同一个 requestId
// 认出同一条消息、不送两遍，所以写法一个字都不能变；这里和各功能的测试（经过后端）一起守着。
import { describe, expect, it } from "vitest";
import {
	AUTOMATIC_REQUEST_PREFIXES,
	backgroundLabel,
	backgroundRequestId,
	dispatchRequestId,
	RESERVED_REQUEST_PREFIXES,
	relayAnswerRequestId,
	relayReportRequestId,
	relayRequestId,
	scheduleLabel,
	scheduleRequestId,
	subagentLabel,
	workerAnswerRequestId,
	workerFailedRequestId,
	workerInputRequestId,
} from "../src/server/header-line.ts";

describe("编号", () => {
	it("定时任务 s、后台命令 b、子 agent a，后面紧跟数字", () => {
		expect(scheduleLabel(5200)).toBe("s5200");
		expect(backgroundLabel(5300)).toBe("b5300");
		expect(subagentLabel(5400)).toBe("a5400");
	});
});

describe("requestId", () => {
	it("九种写法逐字固定", () => {
		expect(scheduleRequestId(5200, 1797000000000)).toBe("schedule:5200:1797000000000");
		expect(backgroundRequestId(5300)).toBe("bg-command:5300");
		expect(relayRequestId(5402)).toBe("relay:5402");
		expect(relayAnswerRequestId(5401)).toBe("relay-answer:5401");
		expect(relayReportRequestId(5402)).toBe("relay:5402:report");
		expect(dispatchRequestId(7)).toBe("dispatch:7");
		expect(workerFailedRequestId(7)).toBe("worker-failed:dispatch:7");
		expect(workerInputRequestId(8)).toBe("worker-input:8");
		expect(workerAnswerRequestId(9)).toBe("worker-answer:9");
	});

	it("自动送来的四种（定时任务、后台命令、子 agent 的两种）都在自动的前缀里；派活和回报的不算自动", () => {
		const automatic = (id: string) => AUTOMATIC_REQUEST_PREFIXES.some((prefix) => id.startsWith(prefix));
		for (const id of [
			scheduleRequestId(1, 2),
			backgroundRequestId(1),
			relayRequestId(1),
			relayAnswerRequestId(1),
			relayReportRequestId(1),
		]) {
			expect(automatic(id), id).toBe(true);
		}
		for (const id of [
			dispatchRequestId(1),
			workerFailedRequestId(1),
			workerInputRequestId(1),
			workerAnswerRequestId(1),
		]) {
			expect(automatic(id), id).toBe(false);
		}
	});

	it("九种都以留给后端的前缀开头，客户端不能用", () => {
		const reserved = (id: string) => RESERVED_REQUEST_PREFIXES.some((prefix) => id.startsWith(prefix));
		for (const id of [
			scheduleRequestId(1, 2),
			backgroundRequestId(1),
			relayRequestId(1),
			relayAnswerRequestId(1),
			relayReportRequestId(1),
			dispatchRequestId(1),
			workerFailedRequestId(1),
			workerInputRequestId(1),
			workerAnswerRequestId(1),
		]) {
			expect(reserved(id), id).toBe(true);
		}
		// CLI 的 requestId 是随机的 UUID，不会撞上。
		expect(reserved("0b0f6f0e-6a55-4c0f-9d0b-2f1f0a8f5c11")).toBe(false);
	});
});

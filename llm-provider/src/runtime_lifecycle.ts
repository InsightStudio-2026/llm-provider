import * as vscode from "vscode";

export class ActiveRequests {
	private closed = false;
	private readonly active = new Map<Promise<unknown>, () => void>();
	run<T>(parent: vscode.CancellationToken, work: (token: vscode.CancellationToken, cancel: () => void) => Promise<T>): Promise<T> {
		if (this.closed || parent.isCancellationRequested) {
			return Promise.reject(new DOMException("Aborted", "AbortError"));
		}
		const emitter = new vscode.EventEmitter<void>();
		let cancelled = false;
		const cancel = () => {
			if (!cancelled) {
				cancelled = true;
				emitter.fire();
			}
		};
		const subscription = parent.onCancellationRequested(cancel);
		const token = {
			get isCancellationRequested() {
				return cancelled;
			},
			onCancellationRequested: emitter.event,
		};
		const pending = Promise.resolve()
			.then(() => {
				if (cancelled) {
					throw new DOMException("Aborted", "AbortError");
				}
				return work(token, cancel);
			})
			.finally(() => {
				subscription.dispose();
				emitter.dispose();
				this.active.delete(pending);
			});
		this.active.set(pending, cancel);
		return pending;
	}
	dispose(): void {
		this.closed = true;
		for (const cancel of this.active.values()) {
			cancel();
		}
	}
	async shutdown(): Promise<void> {
		this.dispose();
		await Promise.allSettled([...this.active.keys()]);
	}
}

const handlers = new Set<() => Promise<void>>();
/** The host's synchronous disposable path and async deactivate share one shutdown promise. */
export function registerShutdown(context: vscode.ExtensionContext, shutdown: () => void | Promise<void>): void {
	let pending: Promise<void> | undefined;
	const start = () =>
		(pending ??= Promise.resolve()
			.then(shutdown)
			.finally(() => handlers.delete(start)));
	handlers.add(start);
	context.subscriptions.push({
		dispose: () => {
			void start().catch(() => {});
		},
	});
}
export async function shutdownRuntime(): Promise<void> {
	const results = await Promise.allSettled([...handlers].map((start) => start()));
	handlers.clear();
	const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
	if (errors.length) {
		throw new AggregateError(
			errors.map((result) => result.reason),
			"Extension shutdown failed"
		);
	}
}

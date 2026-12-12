/** Hidden CLI selector of the global daemon's real Windows Chromium lifecycle worker. */
export const SHARED_BROWSER_WORKER_ARG = "__omp_worker_browser_shared";

/** Environment key carrying the resolved Chromium launch configuration. */
export const SHARED_BROWSER_WORKER_CONFIG_ENV = "OMP_SHARED_BROWSER_WORKER_CONFIG";

/** A worker proves CDP reachability and the actual browser PID before the daemon declares it ready. */
export const SHARED_BROWSER_READY_LOG = String.raw`OMP Chromium ready: pid=([0-9]+) (ws://\S+)`;

/** Parent-to-worker launch contract. */
export interface SharedBrowserWorkerConfig {
	executablePath: string;
	args: string[];
	cwd: string;
	userDataDir: string;
	headless: boolean;
}

/** Transient read-only plan rules; removed from history when plan mode ends. */
export const PLAN_MODE_CONTEXT_MESSAGE_TYPE = "plan-mode-context";

export interface PlanModeState {
	enabled: boolean;
	planFilePath: string;
	workflow?: "parallel" | "iterative";
	reentry?: boolean;
}

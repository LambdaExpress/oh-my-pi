import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import type { ReactNode } from "react";

/** A select ask's options as answer buttons; shared by the collab composer and the browser-relay panel. */
export function AskOptions(props: {
	request: Extract<CollabUiRequest, { kind: "select" }>;
	onPick(label: string): void;
	/** Actual option navigation, for a host-managed inactivity deadline. */
	onActivity?(): void;
}): ReactNode {
	const { request } = props;
	return (
		<div className="sh-ask-options">
			{request.options.map((option, index) => {
				const label = typeof option === "string" ? option : option.label;
				const checked = request.checkedIndices?.includes(index) ?? false;
				const markable = index < (request.markableCount ?? request.options.length);
				return (
					<button
						key={`${request.reqId}-${index}-${label}`}
						type="button"
						className={`sh-ask-option${checked ? " sh-ask-option-checked" : ""}`}
						onKeyDown={() => props.onActivity?.()}
						onClick={() => props.onPick(label)}
					>
						<span className="sh-ask-option-marker">
							{markable
								? request.selectionMarker === "checkbox"
									? checked
										? "☑"
										: "☐"
									: checked
										? "◉"
										: "○"
								: null}
						</span>
						<span className="sh-ask-option-copy">
							<span className="sh-ask-option-label">{label}</span>
							{typeof option !== "string" && option.description && (
								<span className="sh-ask-option-description">{option.description}</span>
							)}
						</span>
					</button>
				);
			})}
		</div>
	);
}

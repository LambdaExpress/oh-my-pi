import type { PwshToolInput } from "../../tools/pwsh";
import { shellPresenter } from "./bash";
import { registerToolPresenter } from "./registry";

export const pwshPresenter = shellPresenter<Partial<PwshToolInput>>({
	title: () => "PowerShell",
	command: args => args?.script,
	cwd: args => args?.cwd,
	env: args => args?.env,
	language: "powershell",
	header: false,
});

registerToolPresenter("pwsh", pwshPresenter);

import { configureI18n, getLocale as getRuntimeLocale, setLocale as pinLocale, t } from "@oh-my-pi/pi-tui/i18n";
import { zhCN } from "./locales/zh-CN";

export const SUPPORTED_LOCALES = ["en", "zh-CN"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

const CATALOGS: Record<Exclude<Locale, "en">, Record<string, string>> = { "zh-CN": zhCN };

/**
 * Detect the system UI language. Prefers explicit locale env vars (POSIX
 * convention), falling back to the runtime's default ICU locale, which
 * follows the OS UI language on Windows (Bun resolves it via ICU).
 */
export function detectSystemLocale(): Locale {
	const envLang = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
	if (/^zh/i.test(envLang)) return "zh-CN";
	// A non-C locale env var is authoritative (e.g. en_US.UTF-8).
	if (envLang && !/^C\b|^POSIX\b/i.test(envLang)) return "en";
	try {
		const locale = Intl.DateTimeFormat().resolvedOptions().locale;
		return /^zh/i.test(locale) ? "zh-CN" : "en";
	} catch {
		return "en";
	}
}

/** Install a live setting reader after the settings graph has initialized. */
export function configureLocaleFromSettings(readSetting?: () => Locale | "auto"): void {
	configureI18n({
		resolveLocale: () => {
			try {
				const setting = readSetting?.();
				return setting === undefined || setting === "auto" ? detectSystemLocale() : setting;
			} catch {
				return detectSystemLocale();
			}
		},
		catalogFor: locale => (locale === "zh-CN" ? CATALOGS["zh-CN"] : undefined),
	});
}

configureLocaleFromSettings();

/** 固定当前 locale；null/非法值 = 恢复为 settings 驱动。main.ts、runCli 帮助路径、设置面板保存、测试使用。 */
export function setLocale(locale: string | null | undefined): void {
	pinLocale(typeof locale === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(locale) ? locale : null);
}

export function getLocale(): Locale {
	const locale = getRuntimeLocale();
	return (SUPPORTED_LOCALES as readonly string[]).includes(locale) ? (locale as Locale) : "en";
}

/** Tool metadata only: these two established labels remain English in every locale. */
export function toolActivityLabel(label: string): string {
	return label === "Read" || label === "SSH Transfer" ? label : t(label);
}

/**
 * 渲染用户可见文本。键 = 英文原文；zh-CN 命中返回译文，未命中回退英文。params 插值 {name}。
 * 实现在 @oh-my-pi/pi-tui/i18n，终端组件通过它共享同一套 locale 状态。
 */
export { t };

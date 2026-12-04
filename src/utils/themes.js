// Admin-only UI themes. "default" means no theme stylesheet is applied.
export const THEMES = ["default", "hello-kitty", "dark", "cukur"];

export function normalizeTheme(value) {
	return THEMES.includes(value) ? value : "default";
}

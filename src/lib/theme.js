// Light / dark mode.
//
// The theme is a `data-theme` attribute on <html> ("light" or "dark") that
// globals.css keys its colour tokens on. Until someone picks one with the
// toggle in the top bar, it follows their device's setting; after that their
// choice is remembered in this browser.

export const THEME_KEY = "unischedule.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

// Runs inline in <head> (see app/layout.js) so the right theme is on <html>
// before the first paint, with no flash of the wrong one.
export const themeInitScript = `try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});if(t!=='light'&&t!=='dark')t=window.matchMedia(${JSON.stringify(DARK_QUERY)}).matches?'dark':'light';document.documentElement.setAttribute('data-theme',t)}catch(e){}`;

export function storedTheme() {
	try {
		const t = localStorage.getItem(THEME_KEY);
		return t === "light" || t === "dark" ? t : null;
	} catch {
		return null;
	}
}

export function systemTheme() {
	return typeof window !== "undefined" && window.matchMedia(DARK_QUERY).matches
		? "dark"
		: "light";
}

export function currentTheme() {
	if (typeof document === "undefined") return "light";
	return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

// Puts `theme` on <html> in one step. Transitions are off while the new
// colours are applied, then back on from the next frame, so nothing fades.
export function applyTheme(theme) {
	const root = document.documentElement;
	if (root.getAttribute("data-theme") === theme) return;
	root.setAttribute("data-theme-switching", "");
	root.setAttribute("data-theme", theme);
	// Apply the new styles now, while transitions are still off.
	void window.getComputedStyle(root).color;
	window.requestAnimationFrame(() => root.removeAttribute("data-theme-switching"));
}

// Applies `theme` and remembers it as this browser's choice.
export function saveTheme(theme) {
	applyTheme(theme);
	try {
		localStorage.setItem(THEME_KEY, theme);
	} catch {
		// Private windows can refuse storage; the theme still applies for now.
	}
}

// While no choice is saved, keep following the device's setting as it changes.
// Returns an unsubscribe function.
export function followSystemTheme(onChange) {
	if (typeof window === "undefined") return () => {};
	const mq = window.matchMedia(DARK_QUERY);
	const handler = () => {
		if (storedTheme()) return;
		const t = mq.matches ? "dark" : "light";
		applyTheme(t);
		onChange?.(t);
	};
	mq.addEventListener("change", handler);
	return () => mq.removeEventListener("change", handler);
}
